# Demo — HSP Agent Allowance (judge walkthrough, ~10 minutes)

**What to watch:** an owner grants an AI agent a *scoped* allowance, the agent settles an
invoice through HSP on its own, and the owner can kill the allowance at any time. The
safety rules are enforced on-chain, not by trusting the agent.

## 0. Setup (2 min, local — no real money, no accounts)

```bash
cd contracts && forge test            # 22/22 unit tests pass
cd .. && bash scripts/e2e-anvil.sh    # full flow on anvil, prints every step + PASS lines
```

The E2E script starts anvil, deploys `HSPAllowance`, funds test wallets, creates grant 0
(per-payment cap 10 USDC, total cap 25 USDC, 7-day expiry, payees 1 + 2), registers a
5 USDC invoice to payee1, runs the agent (mock HSP adapter — clearly labelled), and
verifies on-chain: invoice `settled=true`, HSP order `mock-hsp-0001`, grant spent 5 USDC,
settlement tx `0x162371ca…81f63b6` (block 8, anvil).

## 1. The allowance (web UI, 3 min)

Start the UI against the anvil deployment (see README quickstart), open
http://localhost:3000. The banner says which HSP adapter is active — **MOCK** for the
local demo (no real HSP payment is made), **REAL** when pointed at the HSP QA server.

1. **Create allowance:** agent address prefilled, caps 10 / 25 USDC, expiry +7 days,
   payees prefilled → *Create grant* → tx confirms.
2. **Register invoice:** grant 0, payee1, 5 USDC, memo "data-labeling batch 7" →
   *Register invoice* → tx confirms.
3. **Pay as agent:** click *Pay as agent* on the invoice → the agent creates the HSP
   order, polls its status, records the settlement on-chain. The row flips to
   `SETTLED` with the HSP order id.
4. **Activity feed** shows each step with the adapter label (`mock` here).

## 2. Break it (3 min — the safety story)

These are the checks the contract enforces; each one is a unit test too
(`contracts/test/HSPAllowance.t.sol`):

1. **Over the per-payment cap:** register a 15 USDC invoice → the contract reverts
   (`OverPerPaymentCap`).
2. **Over the total cap:** settle 10 + 10 USDC, then try a third 10 USDC invoice →
   reverts (`OverTotalCap`); a 5 USDC invoice still settles (25 − 20 = 5 remaining).
3. **Non-whitelisted payee:** register an invoice to a stranger → reverts
   (`PayeeNotWhitelisted`); remove a payee, then try to settle their open invoice →
   reverts.
4. **Double-settlement:** settle an invoice, then record the same HSP order id again →
   reverts (`HspOrderAlreadyRecorded`); settle the same invoice twice →
   reverts (`InvoiceAlreadySettled`).
5. **Revoke:** *Revoke grant* in the UI → every later settlement under that grant
   reverts (`GrantAlreadyRevoked`), and new invoices cannot be created.
6. **Expiry:** warp past the expiry (`vm.warp` in tests) → settlement reverts
   (`GrantExpired`).

## 3. Real HSP (when the QA endpoint is reachable)

```bash
cd agent
RPC_URL=https://testnet.hsk.xyz CHAIN_ID=133 ALLOWANCE_ADDRESS=<testnet deployment> \
  AGENT_KEY_FILE=~/workspace/hsk/keys/agent.json HSP_ADAPTER=real \
  npx tsx src/agent.ts
```

The agent discovers the HSP tools at runtime (`tools/list`), creates the order with
`hsp_create_order`, polls `hsp_get_order_status`, and records the settlement on-chain
with the real HSP order id. The UI banner flips to **REAL HSP MCP adapter active** and
shows the tools offered.

**Current status (28 Nov 2026, honest):** the HSP QA endpoint and the HSK testnet RPC
both time out on JSON-RPC POSTs from this VM (GETs answer: testnet RPC 403, MCP empty
reply, explorer 200; POSTs hang past 30 s). The testnet deployment + real-HSP E2E are
therefore pending network access — the full flow is demonstrated locally with the mock
adapter, and the real adapter code is written, schema-first, and verified to fail closed
(timeout error, no fake settlement). See STATUS.md for the exact probe results and what
is needed to run the real flow (testnet HSK + testnet USDC via the Circle faucet →
bridge route).
