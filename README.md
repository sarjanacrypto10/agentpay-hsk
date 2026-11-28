# HSP Agent Allowance — Agent Payments & A2A Settlement on HSP

**HSK Chain Horizon Hackathon · Seoul — Track 2: Agent Payments & A2A Settlement.**
An agent-to-agent payment agent built on HSP (HashKey Settlement Platform) with a
scoped-allowance safety layer. An owner grants an AI agent a capped, expiring allowance;
the agent settles invoices through HSP Payment Orders; the owner can revoke anytime;
every step is auditable on-chain.

## The problem

AI agents are starting to hire and pay each other — for data, compute, labels, API calls.
But giving an agent your wallet is a blank cheque: a compromised or misaligned agent can
drain everything, pay anyone, forever. The existing Track 2 entries are mostly bare
Payment Mandates: the agent can charge within a mandate, but there is no per-payment cap,
no total budget, no payee whitelist, no expiry, and no on-chain audit trail tying each
payment to the permission that allowed it.

**HSP Agent Allowance** adds least-privilege safety to the HSP payment flow:

| Control | How it works |
|---|---|
| Per-payment cap | No single invoice above the cap can settle |
| Total cap | The grant stops spending once the budget is used |
| Expiry | Grants die at a fixed time; late settlements revert |
| Payee whitelist | Only pre-approved receiving agents can be paid |
| Revocation | The owner revokes instantly; unpaid invoices can never settle |
| No double-settlement | One HSP order id settles exactly one invoice |
| Audit trail | Every grant, invoice, settlement and revocation is an on-chain event |

A compromised agent key can only ever spend what the grants already allow.

## Architecture

```
Owner ── grant (caps, expiry, whitelist) ──▶ HSPAllowance.sol (HSK Chain)
Owner ── invoice (payee + exact amount) ──▶ HSPAllowance.sol
Agent ── watches InvoiceCreated events ──▶ allowance checks (fail fast)
Agent ── hsp_create_order ──▶ HSP MCP ──▶ HSP Gateway executes payment
Agent ── hsp_get_order_status (poll) ──▶ settled?
Agent ── recordHspSettlement ──▶ HSPAllowance.sol (HSP order id = receipt)
Owner ── revoke anytime ──▶ HSPAllowance.sol
```

**What the contract does NOT do:** it never moves tokens. Settlement is HSP's job — the
HSP Gateway verifies the mandate and executes the on-chain payment on the HSK Chain /
Sepolia rails. `HSPAllowance` is the policy + audit layer: it decides what the agent is
*allowed* to settle, and it records what *was* settled, with the HSP order id as the
receipt. Keeping money movement in HSP and policy on-chain means the safety rules hold
even if the agent service is compromised.

**Components:**

- `contracts/src/HSPAllowance.sol` — grants, payee whitelist, invoices, settlement
  recording, revocation, audit events. 22 unit tests, all passing.
- `agent/src/mcp.ts` — HSP MCP client (streamable HTTP JSON-RPC). The HSP tool parameter
  schemas are not published anywhere public, so the client discovers them at runtime via
  `tools/list` and maps canonical order fields onto the real schema by name; an unmappable
  required property fails loudly instead of guessing money fields.
- `agent/src/mock-hsp.ts` — mock HSP adapter with the same interface, deterministic
  lifecycle (created → processing → settled), clearly labelled `mock` everywhere.
- `agent/src/agent.ts` — the agent sweep loop (one-shot or watch mode).
- `agent/src/server.ts` + `agent/public/index.html` — minimal web UI: create allowance,
  list orders with HSP status, pay as agent, revoke, activity feed with explorer links.
- `scripts/e2e-anvil.sh` — full local E2E on anvil with the mock adapter.

## Quickstart (local demo, mock HSP)

Prerequisites: Node 22+, Foundry (`forge`, `cast`, `anvil`).

```bash
# 1. Contracts: build + unit tests (22/22)
cd contracts && forge build && forge test

# 2. Full local E2E on anvil (deploy → grant → invoice → agent settles via mock HSP)
cd .. && bash scripts/e2e-anvil.sh

# 3. Web UI (against a running anvil + deployed contract; see demo.md for the steps)
cd agent && npm install
RPC_URL=http://127.0.0.1:8546 CHAIN_ID=31337 ALLOWANCE_ADDRESS=<deployed> \
  AGENT_KEY_FILE=~/workspace/hsk/keys/agent.json \
  OWNER_KEY_FILE=~/workspace/hsk/keys/owner.json HSP_ADAPTER=mock \
  npx tsx src/server.ts   # → http://localhost:3000
```

## Real HSP (when the QA endpoint is reachable)

```bash
cd agent
RPC_URL=https://testnet.hsk.xyz CHAIN_ID=133 ALLOWANCE_ADDRESS=<deployed on HSK testnet> \
  AGENT_KEY_FILE=~/workspace/hsk/keys/agent.json HSP_ADAPTER=real \
  HSP_MCP_URL=https://apigw-hackathon-qa.hskchain.net/mcp/hsp \
  npx tsx src/agent.ts
```

The agent discovers the HSP tools at runtime (`tools/list`), creates the order with
`hsp_create_order`, polls `hsp_get_order_status`, and records the settlement on-chain.
If the MCP endpoint is unreachable the agent fails closed with a clear timeout error —
it never records a settlement it did not verify.

## Testnet funds (no real money anywhere)

- Testnet HSK: HSKChain Testnet Faucet (https://faucet.hashkeychain.net/faucet) —
  **claimed 28 Nov 2026, 0.1 tHSK to the deployer** (one claim per address per 24h).
- Testnet USDC for HSP payments: Circle faucet (https://faucet.circle.com) on Ethereum
  Sepolia → bridge Sepolia USDC to HSK testnet
  (https://hskchain-testnet.bridge.hskchain.net/). **Not yet claimed — next step.**

## Deployments

| Network | Contract | Status |
|---|---|---|
| Anvil (local, chain 31337) | `0x78220070E62F57D75B0075A59eABFf51a364756B` | E2E verified (see below) |
| HSK Chain Testnet (133) | `0x78220070E62F57D75B0075A59eABFf51a364756B` | **Deployed 28 Nov 2026** — deploy tx `0xde61b763044f31749dd42630296e87857fff7d48d14154bf3d77348b70733a2f` (block 36,336,310, gas 1,499,714). Real HSP E2E still pending: HSP MCP endpoint down (see STATUS.md) |
| HSK Chain Mainnet (177) | — | Out of scope for submission (only required if demo-selected / winning) |

## Verified runs

**Testnet deploy (28 Nov 2026):** `HSPAllowance` deployed on HSK Chain Testnet (chain 133)
at `0x78220070E62F57D75B0075A59eABFf51a364756B`, deploy tx
`0xde61b763044f31749dd42630296e87857fff7d48d14154bf3d77348b70733a2f` (block 36,336,310,
status success, gas 1,499,714, ~1 gwei). Explorer:
https://testnet-explorer.hskchain.net/address/0x78220070E62F57D75B0075A59eABFf51a364756B.
Real HSP E2E (grant → invoice → `hsp_create_order` → settle → `recordHspSettlement`)
still pending: the HSP MCP endpoint returns an empty reply.

**Local E2E on anvil (28 Nov 2026, `scripts/e2e-anvil.sh`):** grant 0 (agent,
per-payment cap 10 USDC, total cap 25 USDC, 7-day expiry, payee1 + payee2) → invoice
5 USDC to payee1 → agent created mock HSP order `mock-hsp-0001` → processing → settled
→ recorded on-chain, tx `0x162371caa8359226986f5e6ea0c47e7598ab893bf04d2aa4162b3b42b81f63b6`
(block 8). Invoice `settled=true`, grant `spent=5,000,000` (5 USDC). All activity log
entries labelled `adapter: "mock"`.

**Web UI test (28 Nov 2026):** `/api/status`, create grant, register invoice, pay as
agent (`settled: true`, `mock-hsp-0001`), revoke — all endpoints 200, UI page 200.

**Fail-closed test (28 Nov 2026):** real MCP client against the unreachable QA endpoint
→ `HSP MCP request timed out after 10000ms`, no order created, no settlement recorded.

## Technologies

Solidity 0.8.24 (Foundry, OpenZeppelin ReentrancyGuard), TypeScript + viem, HSP MCP
(streamable HTTP JSON-RPC), HSK Chain testnet (chain 133). No real money: testnet only.

## Credits

Built on the allowance model of our Aevum entry "AgentPay" (AgentAllowance.sol), adapted
to HSP Payment Mandates. HSP docs: https://hashkey-merchant.github.io/en/index.html#/,
Agentic Payment Guide: https://dorahacks.io/hackathon/hskchainseoul/agentic-payment-guide.
Starter inspiration: the HSP MCP tool set (`hsp_create_order`, `hsp_get_order_status`,
`hsp_cancel_order`, `hsp_query_txs`).

## License

MIT.
