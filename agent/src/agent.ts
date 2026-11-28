/**
 * The agent loop: watch for unpaid invoices under grants this agent serves, and settle
 * them through HSP — only inside the allowance the owner granted.
 *
 *   HSP_ADAPTER=mock pnpm agent        # one sweep against the mock HSP adapter, then exit
 *   HSP_ADAPTER=real pnpm agent        # one sweep against the real HSP MCP server
 *   POLL_SECONDS=60 pnpm agent         # keep watching, sweep every minute
 *
 * Flow per invoice:
 *   1. Read the grant + invoice on-chain; run the allowance checks (caps, expiry,
 *      whitelist is enforced by the contract at record time, revoke).
 *   2. Create an HSP Payment Order via the adapter (real MCP or mock).
 *   3. Poll hsp_get_order_status until the order is settled (or terminally failed).
 *   4. Record the settlement on-chain with the HSP order id as the receipt.
 *
 * The agent never decides who gets paid or how much: the owner registered the invoice.
 * The agent cannot pay more than the caps, cannot settle after expiry/revocation, and
 * cannot record the same HSP order twice — the contract enforces all of it.
 */
import { existsSync, readFileSync, appendFileSync, mkdirSync } from "node:fs";
import { formatUnits, type Hex, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { HspMcpClient, HspError, type CanonicalOrder } from "./mcp.js";
import { MockHspAdapter } from "./mock-hsp.js";
import {
  allowanceAbi,
  checkSettleable,
  explorerTxUrl,
  isActive,
  listInvoiceOrderIds,
  nextGrantId,
  publicClient,
  readGrant,
  readInvoice,
  walletClient,
} from "./allowance.js";

const RPC_URL = process.env.RPC_URL ?? "https://testnet.hsk.xyz";
const CHAIN_ID = Number(process.env.CHAIN_ID ?? 133);
const ALLOWANCE = (process.env.ALLOWANCE_ADDRESS ?? "") as Address;
const ADAPTER = (process.env.HSP_ADAPTER ?? "mock").toLowerCase();
const MCP_URL = process.env.HSP_MCP_URL ?? "https://apigw-hackathon-qa.hskchain.net/mcp/hsp";
const POLL_SECONDS = Number(process.env.POLL_SECONDS ?? 0);
const DATA_DIR = new URL("../data", import.meta.url).pathname;
const ACTIVITY_LOG = `${DATA_DIR}/activity.jsonl`;

function readKey(): Hex {
  const file = process.env.AGENT_KEY_FILE;
  if (file && existsSync(file)) {
    const raw = readFileSync(file, "utf8");
    try {
      const parsed = JSON.parse(raw);
      const item = Array.isArray(parsed.data) ? parsed.data[0] : parsed;
      if (item?.private_key) return item.private_key as Hex;
      if (parsed.privateKey) return parsed.privateKey as Hex;
    } catch {
      /* fall through: treat the file as a raw hex key */
    }
    return raw.trim() as Hex;
  }
  const envKey = process.env.AGENT_KEY;
  if (!envKey) throw new Error("Set AGENT_KEY_FILE or AGENT_KEY (the agent's test-only private key)");
  return envKey as Hex;
}

function logActivity(entry: Record<string, unknown>): void {
  mkdirSync(DATA_DIR, { recursive: true });
  appendFileSync(ACTIVITY_LOG, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
}

function log(msg: string): void {
  console.log(`[agent ${new Date().toISOString()}] ${msg}`);
}

const SETTLED = new Set(["settled", "paid", "completed", "complete", "success", "successful"]);
const FAILED = new Set(["failed", "cancelled", "canceled", "expired", "rejected"]);

type Adapter = { createOrder(o: CanonicalOrder): Promise<{ orderId: string; status: string; adapter: "hsp" | "mock" }>; getOrderStatus(id: string): Promise<{ status: string }> };

export async function settleOne(
  adapter: Adapter,
  adapterName: string,
  grantId: bigint,
  orderId: Hex,
): Promise<void> {
  const client = publicClient(RPC_URL, CHAIN_ID);
  const grant = await readGrant(client, ALLOWANCE, grantId);
  const invoice = await readInvoice(client, ALLOWANCE, grantId, orderId);
  const check = checkSettleable(grant, invoice, Math.floor(Date.now() / 1000));
  if (!check.ok) {
    log(`grant ${grantId} ${orderId}: SKIP — ${check.reason}`);
    return;
  }

  const canonical: CanonicalOrder = {
    amount: formatUnits(invoice.amount, 6),
    currency: "USDC",
    merchant: invoice.payee,
    orderId,
    description: `HSP Agent Allowance invoice ${orderId} (grant ${grantId})`,
  };
  log(`grant ${grantId} ${orderId}: creating HSP order for ${canonical.amount} USDC → ${invoice.payee} [${adapterName}]`);
  const created = await adapter.createOrder(canonical);
  log(`grant ${grantId} ${orderId}: HSP order ${created.orderId} (status ${created.status}) [${adapterName}]`);
  logActivity({ kind: "hsp_order_created", grantId: grantId.toString(), orderId, hspOrderId: created.orderId, amount: canonical.amount, currency: "USDC", payee: invoice.payee, adapter: adapterName });

  // Poll until settled or terminally failed.
  let status = created.status;
  for (let i = 0; i < 10 && !SETTLED.has(status.toLowerCase()) && !FAILED.has(status.toLowerCase()); i++) {
    await new Promise((r) => setTimeout(r, 3000));
    status = (await adapter.getOrderStatus(created.orderId)).status;
    log(`grant ${grantId} ${orderId}: HSP order ${created.orderId} status → ${status} [${adapterName}]`);
  }
  if (FAILED.has(status.toLowerCase())) {
    log(`grant ${grantId} ${orderId}: HSP order ${created.orderId} FAILED (${status}) — not recorded on-chain`);
    logActivity({ kind: "hsp_order_failed", grantId: grantId.toString(), orderId, hspOrderId: created.orderId, status, adapter: adapterName });
    return;
  }
  if (!SETTLED.has(status.toLowerCase())) {
    log(`grant ${grantId} ${orderId}: HSP order ${created.orderId} still ${status} after polling — leaving for the next sweep`);
    return;
  }

  // Record the settlement on-chain. The contract re-checks everything (caps, expiry,
  // revoke, whitelist, no double-settle) — a stale sweep cannot record a bad payment.
  const agentKey = readKey();
  const account = privateKeyToAccount(agentKey);
  const wallet = walletClient(RPC_URL, CHAIN_ID, agentKey);
  const hash = await wallet.writeContract({
    address: ALLOWANCE,
    abi: allowanceAbi,
    functionName: "recordHspSettlement",
    args: [grantId, orderId, created.orderId],
    account,
  });
  const receipt = await publicClient(RPC_URL, CHAIN_ID).waitForTransactionReceipt({ hash });
  log(`grant ${grantId} ${orderId}: SETTLED on-chain via HSP order ${created.orderId} — tx ${hash} (${explorerTxUrl(CHAIN_ID, hash)}) [${adapterName}]`);
  logActivity({
    kind: "settled",
    grantId: grantId.toString(),
    orderId,
    hspOrderId: created.orderId,
    amount: canonical.amount,
    currency: "USDC",
    payee: invoice.payee,
    txHash: hash,
    explorerUrl: explorerTxUrl(CHAIN_ID, hash),
    blockNumber: receipt.blockNumber.toString(),
    adapter: adapterName,
  });
}

export async function sweep(adapter: Adapter, adapterName: string, agentAddress: Address): Promise<number> {
  if (!ALLOWANCE) throw new Error("Set ALLOWANCE_ADDRESS (the deployed HSPAllowance contract)");
  const client = publicClient(RPC_URL, CHAIN_ID);
  const next = await nextGrantId(client, ALLOWANCE);
  let settled = 0;
  for (let grantId = 0n; grantId < next; grantId++) {
    const grant = await readGrant(client, ALLOWANCE, grantId);
    if (grant.agent.toLowerCase() !== agentAddress.toLowerCase()) continue;
    if (!(await isActive(client, ALLOWANCE, grantId))) continue;
    const orderIds = await listInvoiceOrderIds(client, ALLOWANCE, grantId);
    for (const orderId of orderIds) {
      const before = await readInvoice(client, ALLOWANCE, grantId, orderId);
      if (before.settled) continue;
      try {
        await settleOne(adapter, adapterName, grantId, orderId);
        const after = await readInvoice(client, ALLOWANCE, grantId, orderId);
        if (after.settled) settled += 1;
      } catch (err) {
        const msg = err instanceof HspError ? err.message : (err as Error).message;
        log(`grant ${grantId} ${orderId}: ERROR — ${msg}`);
        logActivity({ kind: "error", grantId: grantId.toString(), orderId, error: msg, adapter: adapterName });
      }
    }
  }
  return settled;
}

export async function main(): Promise<void> {
  const agentKey = readKey();
  const agentAddress = privateKeyToAccount(agentKey).address;
  let adapter: Adapter;
  let adapterName: string;
  if (ADAPTER === "real") {
    const mcp = new HspMcpClient(MCP_URL);
    adapter = mcp;
    adapterName = "hsp";
    log(`adapter: REAL HSP MCP (${MCP_URL})`);
  } else {
    if (ADAPTER !== "mock") log(`unknown HSP_ADAPTER "${ADAPTER}", falling back to mock`);
    adapter = new MockHspAdapter();
    adapterName = "mock";
    log("adapter: MOCK HSP (clearly labelled — no real HSP payment is made)");
  }
  log(`agent ${agentAddress} · allowance ${ALLOWANCE} · chain ${CHAIN_ID} · rpc ${RPC_URL}`);
  do {
    const settled = await sweep(adapter, adapterName, agentAddress);
    log(`sweep done: ${settled} invoice(s) settled`);
    if (POLL_SECONDS > 0) {
      log(`watching: next sweep in ${POLL_SECONDS}s`);
      await new Promise((r) => setTimeout(r, POLL_SECONDS * 1000));
    }
  } while (POLL_SECONDS > 0);
}

export function readAgentKey(): Hex {
  return readKey();
}

export function agentConfig(): { rpcUrl: string; chainId: number; allowance: Address; adapter: string; mcpUrl: string } {
  return { rpcUrl: RPC_URL, chainId: CHAIN_ID, allowance: ALLOWANCE, adapter: ADAPTER, mcpUrl: MCP_URL };
}

export function createAdapter(): { adapter: Adapter; name: string } {
  if (ADAPTER === "real") return { adapter: new HspMcpClient(MCP_URL), name: "hsp" };
  return { adapter: new MockHspAdapter(), name: "mock" };
}

// Only run the CLI loop when executed directly (not when imported by the server).
const invokedAsScript =
  process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedAsScript) {
  main().catch((err) => {
    console.error("agent failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
