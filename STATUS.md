# HSP Agent Allowance — Track 2, HSK Chain Horizon Hackathon · Seoul — STATUS

Last updated: 2026-11-28 ~16:50 WIB (testnet deploy done)
Work dir: `~/workspace/hsk/agentpay-hsk/`
Deadline: submissions close **3 Dec 2026 11:00 WIB (04:00 UTC)**. Demo Day 5 Dec Seoul, winners 6 Dec.
Track 2 prize: 6,000 USDT (1st 3,000 / 2nd 2,000 / 3rd 1,000).

## Concept (fixed)
**HSP Agent Allowance**: an agent-to-agent payment agent built on HSP (HashKey Settlement
Platform) with a scoped-allowance safety layer. An owner grants an agent a capped, expiring
allowance (per-payment cap, total cap, expiry, payee whitelist); the agent settles invoices
through HSP Payment Orders via the HSP MCP; the owner can revoke anytime; every step is
auditable on-chain. Differentiator vs the ~10 mandate clones (AgentSettle HSK, MandateSettle,
MandateRail HSP, MandateGuard, VeriSettle, Proof-Gated Payee, Countersign, AgentSubs, Payflow,
BotHire): they do bare mandates; we add least-privilege safety controls + an autonomous agent
loop + an on-chain audit trail. Strongest rival seen: AgentSettle (Ultravioleta DAO) — real
0.10 USDC x402 settlement on Sepolia, receipt contract on HSK mainnet, HSP built+tested, spend
caps 0.50 USDC/tx + 5.00 USDC/day.

## Architecture
- **On-chain (HSK testnet, chain 133): `HSPAllowance.sol`** — policy + audit layer. It never
  moves tokens: settlement is HSP's job (Gateway executes the payment). The contract decides
  what the agent is ALLOWED to settle (caps, expiry, whitelist, revoke) and records what WAS
  settled (`recordHspSettlement`, HSP order id as receipt, recorded exactly once).
- **Agent service (Node/TS + viem):** watches `InvoiceCreated` events, enforces allowance
  rules BEFORE calling HSP, creates the HSP order via MCP, polls status, records the
  settlement on-chain.
- **Web UI:** create allowance, list orders with HSP status, pay as agent, revoke, activity
  feed with explorer links.
- **Mock HSP adapter:** same interface as the real MCP client, in-memory orders, clearly
  labelled MOCK everywhere. Used when the HSP QA endpoint is unreachable.

## Milestones
- [x] Research read (~/workspace/hsk/research-hsk-28nov.md); HSP docs read (API docs JS shell
      only, no usable text; DoraHacks agentic-payment-guide returns 405 to text fetch; HSP
      Developer Manual on hashfans.io is a JS community page — no tool schemas published
      publicly. The MCP client therefore discovers tool schemas at runtime via tools/list.)
- [x] HSP MCP endpoint: **UNREACHABLE from this VM for JSON-RPC POSTs** — POST
      https://apigw-hackathon-qa.hskchain.net/mcp/hsp times out (8s, 20s, 30s retries;
      general internet works: example.com + docs.hskchain.net return 200). Nuance from the
      30s probe: hosts DO answer GETs (MCP: empty reply rc=52 in 0.75s; testnet RPC: HTTP
      403 in 0.6s; explorer: HTTP 200 in 1.6s) — only JSON-RPC POSTs hang. Final 30s POST
      retest 28 Nov ~07:30 WIB: both MCP initialize and testnet eth_chainId timed out at
      30.0s. Same pattern as the Aevum RPC outage. Re-check pending (30s background probe stuck on an approval prompt).
      **Update 28 Nov 16:13 WIB (deploy watch): behaviour changed — POST initialize now
      returns an empty reply (curl rc=52) in ~0.8s instead of a 30s timeout; TLS completes
      (egress CA), request is sent, server closes with no response. Still no JSON-RPC
      result — MCP remains DOWN.**
- [x] HSK testnet RPC: **RECOVERED 28 Nov 16:13 WIB (deploy watch)** — POST eth_chainId
      now returns `0x85` (133), HTTP 200 in ~1.3s; latest block 0x22a6ec8. Previously
      UNREACHABLE for JSON-RPC POSTs (timeout at 8/20/30s; mainnet RPC also timed out in
      the same probe). Recovery likely follows the egress-approval fix ~12:15 WIB (same
      as Aevum). Explorer status unknown (probe pending).
- [x] Contracts: `contracts/src/HSPAllowance.sol` written (grant + whitelist + invoice +
      recordHspSettlement + revoke + audit events). Build passes.
- [x] Tests: `contracts/test/HSPAllowance.t.sol` — **22/22 pass** (caps, expiry, whitelist,
      revoke, no double-settle, same-HSP-order-twice, fuzz).
- [x] Test wallets generated (fresh, test-only, 0600 JSON in `~/workspace/hsk/keys/`, OUTSIDE
      the repo): owner 0xeaD20408c97A97F8526D07d4e34Eeb426f7cbE6C, agent
      0x2E3528865e77F7e7b3D2c11E3046E3dA6d2F2782, payee1
      0x608DDF373F99c9f3A3b07BB6fF63904f26E4c8f7, payee2
      0xc4ac0df3ed0E97A199AE84AE8734458048FD5E1E. Private keys NEVER in the repo, never in chat.
- [x] Agent service — DONE 28 Nov ~07:30 WIB: `agent/src/mcp.ts` (schema-first MCP client:
      initialize → tools/list → tools/call, SSE-aware, 15s timeout, fail-closed), `agent/src/mock-hsp.ts`
      (deterministic mock adapter, labelled MOCK everywhere), `agent/src/allowance.ts`
      (viem reads + client-side enforcement mirroring the contract), `agent/src/agent.ts`
      (sweep loop: enforce → create HSP order → poll → record settlement; one-shot or
      POLL_SECONDS watch mode), `agent/src/verify.ts` (on-chain state check).
      `npx tsc --noEmit` clean.
- [x] Web UI — DONE 28 Nov ~07:35 WIB: `agent/src/server.ts` (node:http, no framework) +
      `agent/public/index.html` (create grant, grants/invoices table, pay as agent, revoke,
      activity feed, adapter banner). All endpoints tested live against anvil: status,
      create grant, register invoice, settle (`settled: true`, `mock-hsp-0001`), revoke,
      activity — all 200.
- [x] Local E2E on anvil (mock HSP) — PASSED 28 Nov ~07:25 WIB via `scripts/e2e-anvil.sh`:
      grant 0 (10/25 USDC, 7-day expiry) → invoice 5 USDC to payee1 → agent created mock
      HSP order `mock-hsp-0001` → processing → settled → recorded on-chain, tx
      `0x162371caa8359226986f5e6ea0c47e7598ab893bf04d2aa4162b3b42b81f63b6` (block 8).
      Invoice settled=true, grant spent=5,000,000. (One fix en route: a remembered anvil
      funder key was wrong by one hex digit — keys are now always taken from anvil's own log.)
- [x] Real-adapter fail-closed test — PASSED 28 Nov ~07:35 WIB: MCP client against the
      unreachable QA endpoint → `HSP MCP request timed out after 10000ms`, no order
      created, no settlement recorded, no fake activity.
- [x] Testnet deploy — DONE 28 Nov ~16:49 WIB: `HSPAllowance` deployed on HSK Chain
      Testnet (chain 133) at `0x78220070E62F57D75B0075A59eABFf51a364756B`, deploy tx
      `0xde61b763044f31749dd42630296e87857fff7d48d14154bf3d77348b70733a2f` (block
      36,336,310, status success, gas 1,499,714 @ ~1 gwei, cost ~0.0015 tHSK).
      Contract code verified on-chain via `cast code`. Deployer balance after deploy:
      ~0.0985 tHSK.
- [ ] Real HSP E2E on testnet — BLOCKED on MCP reachability (deploy done; grant/invoice/
      agent-settle flow waits for the MCP to answer) + testnet USDC not yet claimed
- [x] DoraHacks registration — DONE 28 Nov ~16:46 WIB: "Congratulations! You have
      successfully registered for HSK Chain Horizon Hackathon · Seoul." Field 208
      hackers / 60 builds.
- [x] GitHub repo — DONE 28 Nov ~16:46 WIB: https://github.com/sarjanacrypto10/agentpay-hsk
      (public, 1 commit, 788 files, secret scan clean; gh as sarjanacrypto10)
- [x] Testnet HSK faucet — DONE 28 Nov ~16:46 WIB: 0.1 tHSK claimed via
      https://faucet.hashkeychain.net/faucet (reCAPTCHA checkbox only, no wallet
      connect; balance verified on-chain 0.1 tHSK; 1 claim per address per 24h)
- [x] README + demo.md — DONE 28 Nov ~07:40 WIB (README updated with the testnet
      deployment 28 Nov ~16:50 WIB)

## Blockers
1. **HSP MCP endpoint unreachable from this VM** (timeout at 8/20/30s; final 30s POST retest
   28 Nov ~07:30 WIB also timed out). Live HSP orders cannot be created from here until it
   recovers or another route is found. Nuance: hosts answer GETs (MCP empty reply rc=52 in
   0.75s; testnet RPC HTTP 403 in 0.6s; explorer HTTP 200) — only JSON-RPC POSTs hang.
   **Update 28 Nov 16:13 WIB: POST initialize now fails fast — empty reply rc=52 in ~0.8s
   (was 30s timeout). Still no JSON-RPC result; endpoint remains down.**
   Mitigation: the MCP client is written schema-first (discovers tools at runtime), and the
   mock adapter runs the full flow locally; swap `HSP_ADAPTER=real` when the endpoint
   answers. Fail-closed verified: timeout error, no fake settlement.
2. **HSK testnet RPC — RESOLVED 28 Nov 16:13 WIB** (POST eth_chainId → `0x85`, HTTP 200
   in ~1.3s; block 0x22a6ec8). Previously unreachable (timeout at 8/20/30s; mainnet RPC also
   timed out). Testnet deploy + on-chain verification are now possible from this VM once
   the MCP + funds blockers clear.
3. **Testnet funds (parent-side):** testnet HSK from the HSKChain Testnet Faucet; testnet
   USDC via Circle faucet (Sepolia) → bridge to HSK testnet
   (https://hskchain-testnet.bridge.hskchain.net/). Circle faucet / bridge may need a human
   (captcha / wallet connect). No real money involved anywhere — all testnet.
   **Update 28 Nov ~16:46 WIB: testnet HSK CLAIMED — 0.1 tHSK, balance verified
   on-chain (faucet.hashkeychain.net, 1 claim/address/24h).** Testnet USDC still
   unclaimed: no HSK testnet USDC contract address published in the repo; Circle faucet
   + bridge is the next funds step (needs Sepolia ETH for bridge gas too).

## Build complete (28 Nov 2026 ~07:40 WIB) — testnet deployed 28 Nov ~16:49 WIB
Contract deployed on HSK testnet (0x7822…756B, block 36,336,310), 22/22 tests pass,
`tsc` clean, local anvil E2E passes, UI tested live end-to-end, real-adapter failure
mode verified fail-closed, README + demo.md written, repo public, DoraHacks registered,
no key material in the repo. What remains: (a) real HSP E2E — blocked only by the HSP
MCP endpoint (empty reply) + testnet USDC not yet claimed; (b) demo video; (c) DoraHacks
submit before 3 Dec 11:00 WIB (mainnet NOT required to submit).

## Key facts
- HSP MCP: https://apigw-hackathon-qa.hskchain.net/mcp/hsp — tools hsp_create_order,
  hsp_get_order_status, hsp_cancel_order, hsp_query_txs (parameter schemas NOT published;
  discover via tools/list at runtime).
- HSP API docs: https://hashkey-merchant.github.io/en/index.html#/ — HSP Developer Manual:
  top nav at https://hashfans.io/ — Agentic Payment Guide:
  https://dorahacks.io/hackathon/hskchainseoul/agentic-payment-guide
- HSK testnet: chain 133, RPC https://testnet.hsk.xyz, explorer
  https://testnet-explorer.hskchain.net. Mainnet: chain 177, RPC https://mainnet.hsk.xyz.
- Judging: content completeness, logical clarity, technical rationality, practical
  implementability (no weights). Submission: public GitHub repo + demo video + basic info;
  no pitch deck required. Mainnet deploy NOT required to submit (only demo-selected /
  winning teams must deploy on mainnet).
- Field (28 Nov ~06:45 WIB): 196 hackers, 49 builds. Track 2 crowded with mandate clones.
