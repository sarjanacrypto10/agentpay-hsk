// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {HSPAllowance} from "../src/HSPAllowance.sol";

/// @notice Unit tests for HSPAllowance: the policy + audit layer for agent-to-agent
///         payments settled through HSP. The contract never moves tokens; settlement is
///         HSP's job. These tests prove the policy (caps, expiry, whitelist, revoke,
///         no double-settlement) holds no matter what the agent does.
contract HSPAllowanceTest is Test {
    HSPAllowance allowance;

    address owner = makeAddr("owner");
    address agent = makeAddr("agent");
    address payee1 = makeAddr("payee1");
    address payee2 = makeAddr("payee2");
    address stranger = makeAddr("stranger");

    bytes32 constant INV1 = keccak256("invoice-1");
    bytes32 constant INV2 = keccak256("invoice-2");
    uint256 constant PER_CAP = 10e6; // 10 USDC per payment
    uint256 constant TOTAL_CAP = 25e6; // 25 USDC total

    function setUp() public {
        allowance = new HSPAllowance();
    }

    function _grant() internal returns (uint256 grantId) {
        address[] memory payees = new address[](2);
        payees[0] = payee1;
        payees[1] = payee2;
        vm.prank(owner);
        grantId = allowance.createGrant(agent, PER_CAP, TOTAL_CAP, uint64(block.timestamp + 7 days), payees);
    }

    function _invoice(uint256 grantId, bytes32 orderId, address payee, uint256 amount) internal {
        vm.prank(owner);
        allowance.createInvoice(grantId, orderId, payee, amount, "test invoice");
    }

    function _settle(uint256 grantId, bytes32 orderId, string memory hspOrderId) internal {
        vm.prank(agent);
        allowance.recordHspSettlement(grantId, orderId, hspOrderId);
    }

    // ---------- grants ----------

    function test_createGrant_setsFieldsAndWhitelist() public {
        uint256 grantId = _grant();
        HSPAllowance.Grant memory g = allowance.grantOf(grantId);
        assertEq(g.owner, owner);
        assertEq(g.agent, agent);
        assertEq(g.perPaymentCap, PER_CAP);
        assertEq(g.totalCap, TOTAL_CAP);
        assertEq(g.spent, 0);
        assertFalse(g.revoked);
        assertTrue(allowance.isPayee(grantId, payee1));
        assertTrue(allowance.isPayee(grantId, payee2));
        assertFalse(allowance.isPayee(grantId, stranger));
        assertTrue(allowance.isActive(grantId));
        assertEq(allowance.remaining(grantId), TOTAL_CAP);
    }

    function test_createGrant_rejectsZeroAgent() public {
        address[] memory payees = new address[](1);
        payees[0] = payee1;
        vm.prank(owner);
        vm.expectRevert(HSPAllowance.ZeroAddress.selector);
        allowance.createGrant(address(0), PER_CAP, TOTAL_CAP, uint64(block.timestamp + 1 days), payees);
    }

    function test_createGrant_rejectsPerCapAboveTotalCap() public {
        address[] memory payees = new address[](1);
        payees[0] = payee1;
        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(HSPAllowance.OverPerPaymentCap.selector, TOTAL_CAP + 1, TOTAL_CAP)
        );
        allowance.createGrant(agent, TOTAL_CAP + 1, TOTAL_CAP, uint64(block.timestamp + 1 days), payees);
    }

    function test_createGrant_rejectsExpired() public {
        address[] memory payees = new address[](1);
        payees[0] = payee1;
        vm.prank(owner);
        vm.expectRevert(HSPAllowance.ExpiredGrant.selector);
        allowance.createGrant(agent, PER_CAP, TOTAL_CAP, uint64(block.timestamp), payees);
    }

    function test_createGrant_rejectsEmptyPayees() public {
        address[] memory payees = new address[](0);
        vm.prank(owner);
        vm.expectRevert(HSPAllowance.NoPayees.selector);
        allowance.createGrant(agent, PER_CAP, TOTAL_CAP, uint64(block.timestamp + 1 days), payees);
    }

    function test_addRemovePayee() public {
        uint256 grantId = _grant();
        vm.prank(owner);
        allowance.addPayee(grantId, stranger);
        assertTrue(allowance.isPayee(grantId, stranger));
        vm.prank(owner);
        allowance.removePayee(grantId, stranger);
        assertFalse(allowance.isPayee(grantId, stranger));
    }

    function test_addPayee_rejectsNonOwner() public {
        uint256 grantId = _grant();
        vm.prank(stranger);
        vm.expectRevert(HSPAllowance.NotOwner.selector);
        allowance.addPayee(grantId, stranger);
    }

    function test_revokeGrant_blocksEverything() public {
        uint256 grantId = _grant();
        _invoice(grantId, INV1, payee1, 5e6);
        vm.prank(owner);
        allowance.revokeGrant(grantId);
        assertFalse(allowance.isActive(grantId));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(HSPAllowance.GrantAlreadyRevoked.selector, grantId));
        allowance.recordHspSettlement(grantId, INV1, "hsp-1");
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(HSPAllowance.GrantAlreadyRevoked.selector, grantId));
        allowance.createInvoice(grantId, INV2, payee1, 5e6, "too late");
    }

    function test_revokeGrant_rejectsNonOwner() public {
        uint256 grantId = _grant();
        vm.prank(agent);
        vm.expectRevert(HSPAllowance.NotOwner.selector);
        allowance.revokeGrant(grantId);
    }

    // ---------- invoices ----------

    function test_createInvoice_rejectsNonWhitelistedPayee() public {
        uint256 grantId = _grant();
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(HSPAllowance.PayeeNotWhitelisted.selector, stranger));
        allowance.createInvoice(grantId, INV1, stranger, 5e6, "nope");
    }

    function test_createInvoice_rejectsOverPerPaymentCap() public {
        uint256 grantId = _grant();
        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(HSPAllowance.OverPerPaymentCap.selector, PER_CAP + 1, PER_CAP)
        );
        allowance.createInvoice(grantId, INV1, payee1, PER_CAP + 1, "too big");
    }

    function test_createInvoice_rejectsDuplicateOrderId() public {
        uint256 grantId = _grant();
        _invoice(grantId, INV1, payee1, 5e6);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(HSPAllowance.InvoiceAlreadyExists.selector, INV1));
        allowance.createInvoice(grantId, INV1, payee2, 5e6, "dup");
    }

    // ---------- recordHspSettlement ----------

    function test_recordSettlement_marksSettledAndRecordsReceipt() public {
        uint256 grantId = _grant();
        _invoice(grantId, INV1, payee1, 5e6);
        vm.prank(agent);
        vm.expectEmit(true, true, false, true, address(allowance));
        emit HSPAllowance.InvoiceSettled(grantId, INV1, "hsp-order-1", owner, agent, payee1, 5e6);
        allowance.recordHspSettlement(grantId, INV1, "hsp-order-1");

        assertEq(allowance.grantOf(grantId).spent, 5e6);
        assertEq(allowance.remaining(grantId), TOTAL_CAP - 5e6);
        assertTrue(allowance.isHspOrderRecorded("hsp-order-1"));
        HSPAllowance.Invoice memory inv = allowance.invoiceOf(grantId, INV1);
        assertTrue(inv.settled);
        assertEq(inv.hspOrderId, "hsp-order-1");
        assertEq(inv.settledBy, agent);
        assertEq(inv.settledAt, block.timestamp);
    }

    function test_recordSettlement_rejectsDoubleSettle() public {
        uint256 grantId = _grant();
        _invoice(grantId, INV1, payee1, 5e6);
        _settle(grantId, INV1, "hsp-order-1");
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(HSPAllowance.InvoiceAlreadySettled.selector, INV1));
        allowance.recordHspSettlement(grantId, INV1, "hsp-order-2");
    }

    function test_recordSettlement_rejectsSameHspOrderTwice() public {
        // One HSP payment must never settle two invoices.
        uint256 grantId = _grant();
        _invoice(grantId, INV1, payee1, 5e6);
        _invoice(grantId, INV2, payee2, 5e6);
        _settle(grantId, INV1, "hsp-order-1");
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(HSPAllowance.HspOrderAlreadyRecorded.selector, "hsp-order-1")
        );
        allowance.recordHspSettlement(grantId, INV2, "hsp-order-1");
    }

    function test_recordSettlement_rejectsEmptyHspOrderId() public {
        uint256 grantId = _grant();
        _invoice(grantId, INV1, payee1, 5e6);
        vm.prank(agent);
        vm.expectRevert(HSPAllowance.EmptyHspOrderId.selector);
        allowance.recordHspSettlement(grantId, INV1, "");
    }

    function test_recordSettlement_rejectsNonAgent() public {
        uint256 grantId = _grant();
        _invoice(grantId, INV1, payee1, 5e6);
        vm.prank(stranger);
        vm.expectRevert(HSPAllowance.NotAgent.selector);
        allowance.recordHspSettlement(grantId, INV1, "hsp-order-1");
        vm.prank(owner);
        vm.expectRevert(HSPAllowance.NotAgent.selector);
        allowance.recordHspSettlement(grantId, INV1, "hsp-order-1");
    }

    function test_recordSettlement_rejectsOverTotalCap() public {
        // 10 + 10 + 10 = 30 > 25 total cap: the third settlement must fail.
        uint256 grantId = _grant();
        _invoice(grantId, INV1, payee1, 10e6);
        _invoice(grantId, INV2, payee2, 10e6);
        bytes32 inv3 = keccak256("invoice-3");
        _invoice(grantId, inv3, payee1, 10e6);
        _settle(grantId, INV1, "hsp-order-1");
        _settle(grantId, INV2, "hsp-order-2");
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(HSPAllowance.OverTotalCap.selector, 20e6, 10e6, TOTAL_CAP)
        );
        allowance.recordHspSettlement(grantId, inv3, "hsp-order-3");
        // ...but a smaller invoice that fits the remaining 5 still works.
        bytes32 inv4 = keccak256("invoice-4");
        _invoice(grantId, inv4, payee2, 5e6);
        _settle(grantId, inv4, "hsp-order-4");
        assertEq(allowance.grantOf(grantId).spent, TOTAL_CAP);
    }

    function test_recordSettlement_rejectsAfterExpiry() public {
        uint256 grantId = _grant();
        _invoice(grantId, INV1, payee1, 5e6);
        vm.warp(block.timestamp + 7 days);
        assertFalse(allowance.isActive(grantId));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(HSPAllowance.GrantExpired.selector, grantId));
        allowance.recordHspSettlement(grantId, INV1, "hsp-order-1");
    }

    function test_recordSettlement_rejectsRemovedPayee() public {
        uint256 grantId = _grant();
        _invoice(grantId, INV1, payee1, 5e6);
        vm.prank(owner);
        allowance.removePayee(grantId, payee1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(HSPAllowance.PayeeNotWhitelisted.selector, payee1));
        allowance.recordHspSettlement(grantId, INV1, "hsp-order-1");
    }

    function test_recordSettlement_rejectsUnknownInvoice() public {
        uint256 grantId = _grant();
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(HSPAllowance.InvoiceNotFound.selector, INV1));
        allowance.recordHspSettlement(grantId, INV1, "hsp-order-1");
    }

    // ---------- fuzz ----------

    function testFuzz_recordSettlement(uint256 amount) public {
        amount = bound(amount, 1, PER_CAP);
        uint256 grantId = _grant();
        _invoice(grantId, INV1, payee1, amount);
        _settle(grantId, INV1, "hsp-order-1");
        assertEq(allowance.grantOf(grantId).spent, amount);
        assertTrue(allowance.invoiceOf(grantId, INV1).settled);
    }
}
