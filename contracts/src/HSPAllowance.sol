// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title HSPAllowance
/// @notice Let an AI agent pay other agents through HSP — inside a scope you define, and nothing more.
///
/// An owner creates a grant for one agent: a per-payment cap, a total cap, an expiry time,
/// and a whitelist of payees. The owner registers invoices (payee + exact amount) the agent
/// may settle. The agent then settles each invoice through HSP (HashKey Settlement Platform):
/// it creates an HSP Payment Order via the HSP MCP, the HSP Gateway verifies and executes the
/// on-chain payment, and the agent records the HSP order id back here. The owner can revoke
/// the grant at any time. Every grant, payment and revocation is an on-chain event, so the
/// whole allowance is auditable.
///
/// What this contract does NOT do: it never moves tokens itself. Settlement is HSP's job —
/// the Gateway executes the payment on the HSK Chain / Sepolia rails. This contract is the
/// policy and audit layer: it decides what the agent is ALLOWED to settle, and it records
/// what WAS settled, with the HSP order id as the receipt. An HSP order id can be recorded
/// exactly once, so one HSP payment can never be counted twice.
///
/// The agent cannot invent a payee, raise an amount, extend the expiry, settle after
/// revocation, or settle the same invoice twice — the checks below enforce all of it, so a
/// compromised agent key can only ever spend what the grants already allow.
contract HSPAllowance is ReentrancyGuard {
    struct Grant {
        address owner;
        address agent;
        uint256 perPaymentCap;
        uint256 totalCap;
        uint256 spent;
        uint64 expiresAt;
        bool revoked;
    }

    struct Invoice {
        address payee;
        uint256 amount;
        uint64 createdAt;
        bool settled;
        string hspOrderId;
        address settledBy;
        uint64 settledAt;
    }

    uint256 public nextGrantId;
    mapping(uint256 grantId => Grant) private _grants;
    mapping(uint256 grantId => mapping(address payee => bool)) private _payees;
    mapping(uint256 grantId => address[]) private _payeeList;
    mapping(uint256 grantId => mapping(bytes32 orderId => Invoice)) private _invoices;
    mapping(string hspOrderId => bool) private _hspOrderRecorded;

    event GrantCreated(
        uint256 indexed grantId,
        address indexed owner,
        address indexed agent,
        uint256 perPaymentCap,
        uint256 totalCap,
        uint64 expiresAt
    );
    event PayeeAdded(uint256 indexed grantId, address indexed payee);
    event PayeeRemoved(uint256 indexed grantId, address indexed payee);
    event GrantRevoked(uint256 indexed grantId, address indexed owner);
    event InvoiceCreated(
        uint256 indexed grantId, bytes32 indexed orderId, address indexed payee, uint256 amount, string memo
    );
    event InvoiceSettled(
        uint256 indexed grantId,
        bytes32 indexed orderId,
        string hspOrderId,
        address indexed payer,
        address agent,
        address payee,
        uint256 amount
    );

    error ZeroAddress();
    error ZeroAmount();
    error ZeroCap();
    error EmptyHspOrderId();
    error ExpiredGrant();
    error GrantNotFound();
    error NotOwner();
    error NotAgent();
    error GrantAlreadyRevoked(uint256 grantId);
    error GrantExpired(uint256 grantId);
    error PayeeNotWhitelisted(address payee);
    error PayeeAlreadyWhitelisted(address payee);
    error OverPerPaymentCap(uint256 amount, uint256 cap);
    error OverTotalCap(uint256 spent, uint256 amount, uint256 cap);
    error InvoiceAlreadyExists(bytes32 orderId);
    error InvoiceNotFound(bytes32 orderId);
    error InvoiceAlreadySettled(bytes32 orderId);
    error HspOrderAlreadyRecorded(string hspOrderId);
    error NoPayees();

    // ---------- grants ----------

    /// @notice Create a grant for `agent`. The caller becomes the grant owner.
    function createGrant(
        address agent,
        uint256 perPaymentCap,
        uint256 totalCap,
        uint64 expiresAt,
        address[] calldata payees
    ) external returns (uint256 grantId) {
        if (agent == address(0)) revert ZeroAddress();
        if (perPaymentCap == 0 || totalCap == 0) revert ZeroCap();
        if (perPaymentCap > totalCap) revert OverPerPaymentCap(perPaymentCap, totalCap);
        if (expiresAt <= block.timestamp) revert ExpiredGrant();
        if (payees.length == 0) revert NoPayees();

        grantId = nextGrantId++;
        _grants[grantId] = Grant({
            owner: msg.sender,
            agent: agent,
            perPaymentCap: perPaymentCap,
            totalCap: totalCap,
            spent: 0,
            expiresAt: expiresAt,
            revoked: false
        });
        for (uint256 i = 0; i < payees.length; i++) {
            if (payees[i] == address(0)) revert ZeroAddress();
            _payees[grantId][payees[i]] = true;
            _payeeList[grantId].push(payees[i]);
            emit PayeeAdded(grantId, payees[i]);
        }
        emit GrantCreated(grantId, msg.sender, agent, perPaymentCap, totalCap, expiresAt);
    }

    /// @notice Add a payee to the whitelist. Owner only, grant must be active.
    function addPayee(uint256 grantId, address payee) external {
        Grant storage g = _grant(grantId);
        _onlyOwner(g);
        _requireActive(g, grantId);
        if (payee == address(0)) revert ZeroAddress();
        if (_payees[grantId][payee]) revert PayeeAlreadyWhitelisted(payee);
        _payees[grantId][payee] = true;
        _payeeList[grantId].push(payee);
        emit PayeeAdded(grantId, payee);
    }

    /// @notice Remove a payee from the whitelist. Owner only. Invoices already created for
    ///         that payee can no longer be settled (the settle check re-validates the whitelist).
    function removePayee(uint256 grantId, address payee) external {
        Grant storage g = _grant(grantId);
        _onlyOwner(g);
        _requireActive(g, grantId);
        if (!_payees[grantId][payee]) revert PayeeNotWhitelisted(payee);
        _payees[grantId][payee] = false;
        emit PayeeRemoved(grantId, payee);
    }

    /// @notice Revoke a grant immediately. Owner only. Unsettled invoices under it can never settle.
    function revokeGrant(uint256 grantId) external {
        Grant storage g = _grant(grantId);
        _onlyOwner(g);
        if (g.revoked) revert GrantAlreadyRevoked(grantId);
        g.revoked = true;
        emit GrantRevoked(grantId, msg.sender);
    }

    // ---------- invoices ----------

    /// @notice Register an invoice the agent may settle: one `orderId`, one payee, one exact amount.
    /// @dev Owner only. The payee must be whitelisted and the amount within the per-payment cap.
    ///      `memo` is free text (e.g. the service the receiving agent delivered).
    function createInvoice(uint256 grantId, bytes32 orderId, address payee, uint256 amount, string calldata memo)
        external
    {
        Grant storage g = _grant(grantId);
        _onlyOwner(g);
        _requireActive(g, grantId);
        if (payee == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (!_payees[grantId][payee]) revert PayeeNotWhitelisted(payee);
        if (amount > g.perPaymentCap) revert OverPerPaymentCap(amount, g.perPaymentCap);
        if (_invoices[grantId][orderId].payee != address(0)) revert InvoiceAlreadyExists(orderId);

        _invoices[grantId][orderId] = Invoice({
            payee: payee,
            amount: amount,
            createdAt: uint64(block.timestamp),
            settled: false,
            hspOrderId: "",
            settledBy: address(0),
            settledAt: 0
        });
        emit InvoiceCreated(grantId, orderId, payee, amount, memo);
    }

    // ---------- settlement ----------

    /// @notice Record that an invoice was settled through HSP. Agent only.
    /// @dev Call this AFTER the HSP order reached a settled/final state (check
    ///      `hsp_get_order_status` first). The HSP order id is the receipt: it can be
    ///      recorded exactly once, so one HSP payment can never settle two invoices.
    ///      All allowance checks re-run here, so a settlement recorded late — after a
    ///      revoke, an expiry, or a payee removal — reverts.
    function recordHspSettlement(uint256 grantId, bytes32 orderId, string calldata hspOrderId)
        external
        nonReentrant
    {
        if (bytes(hspOrderId).length == 0) revert EmptyHspOrderId();
        if (_hspOrderRecorded[hspOrderId]) revert HspOrderAlreadyRecorded(hspOrderId);
        Grant storage g = _grant(grantId);
        _onlyAgent(g);
        Invoice storage inv = _settleableInvoice(g, grantId, orderId);

        inv.settled = true;
        inv.hspOrderId = hspOrderId;
        inv.settledBy = msg.sender;
        inv.settledAt = uint64(block.timestamp);
        g.spent += inv.amount;
        _hspOrderRecorded[hspOrderId] = true;
        emit InvoiceSettled(grantId, orderId, hspOrderId, g.owner, msg.sender, inv.payee, inv.amount);
    }

    // ---------- views ----------

    function grantOf(uint256 grantId) external view returns (Grant memory) {
        return _grant(grantId);
    }

    function grantPayees(uint256 grantId) external view returns (address[] memory) {
        _grant(grantId);
        return _payeeList[grantId];
    }

    function isPayee(uint256 grantId, address payee) external view returns (bool) {
        _grant(grantId);
        return _payees[grantId][payee];
    }

    function invoiceOf(uint256 grantId, bytes32 orderId) external view returns (Invoice memory) {
        _grant(grantId);
        return _invoices[grantId][orderId];
    }

    function isHspOrderRecorded(string calldata hspOrderId) external view returns (bool) {
        return _hspOrderRecorded[hspOrderId];
    }

    function remaining(uint256 grantId) external view returns (uint256) {
        Grant storage g = _grant(grantId);
        return g.totalCap - g.spent;
    }

    function isActive(uint256 grantId) external view returns (bool) {
        Grant storage g = _grant(grantId);
        return !g.revoked && block.timestamp < g.expiresAt;
    }

    // ---------- internals ----------

    function _grant(uint256 grantId) private view returns (Grant storage g) {
        g = _grants[grantId];
        if (g.owner == address(0)) revert GrantNotFound();
    }

    function _onlyOwner(Grant storage g) private view {
        if (msg.sender != g.owner) revert NotOwner();
    }

    function _onlyAgent(Grant storage g) private view {
        if (msg.sender != g.agent) revert NotAgent();
    }

    function _requireActive(Grant storage g, uint256 grantId) private view {
        if (g.revoked) revert GrantAlreadyRevoked(grantId);
        if (block.timestamp >= g.expiresAt) revert GrantExpired(grantId);
    }

    /// @dev Shared pre-settlement checks. Returns the invoice to settle.
    function _settleableInvoice(Grant storage g, uint256 grantId, bytes32 orderId)
        private
        view
        returns (Invoice storage inv)
    {
        _requireActive(g, grantId);
        inv = _invoices[grantId][orderId];
        if (inv.payee == address(0)) revert InvoiceNotFound(orderId);
        if (inv.settled) revert InvoiceAlreadySettled(orderId);
        if (!_payees[grantId][inv.payee]) revert PayeeNotWhitelisted(inv.payee);
        if (inv.amount > g.perPaymentCap) revert OverPerPaymentCap(inv.amount, g.perPaymentCap);
        if (g.spent + inv.amount > g.totalCap) revert OverTotalCap(g.spent, inv.amount, g.totalCap);
    }
}
