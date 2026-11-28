/**
 * Minimal web UI server for HSP Agent Allowance (no framework, node:http only).
 *
 *   pnpm server        # serves the UI on http://localhost:3000
 *
 * API:
 *   GET  /api/status          adapter, chain, allowance address, agent, HSP reachability
 *   GET  /api/grants          all grants + their invoices (on-chain)
 *   POST /api/grants          owner creates a grant {agent, perPaymentCap, totalCap, expiresAt, payees}
 *   POST /api/invoices        owner registers an invoice {grantId, payee, amount, memo}
 *   POST /api/settle          agent settles one invoice now {grantId, orderId}
 *   POST /api/revoke          owner revokes a grant {grantId}
 *   GET  /api/activity        activity log (settlements, HSP orders, errors)
 *   GET  /api/orders          HSP orders known to this server's adapter
 *
 * Amounts are USDC with 6 decimals in the JSON API (e.g. "5.00" or 5000000 base units
 * are both accepted for amounts: a string with a decimal point is parsed as USDC,
 * an integer is taken as base units).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { keccak256, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { HspMcpClient } from "./mcp.js";
import { MockHspAdapter } from "./mock-hsp.js";
import {
  agentConfig,
  createAdapter,
  readAgentKey,
  settleOne,
} from "./agent.js";
import {
  allowanceAbi,
  explorerAddressUrl,
  explorerTxUrl,
  listInvoiceOrderIds,
  nextGrantId,
  publicClient,
  readGrant,
  readInvoice,
  walletClient,
} from "./allowance.js";

const PORT = Number(process.env.PORT ?? 3000);
const { rpcUrl, chainId, allowance, adapter: adapterName, mcpUrl } = agentConfig();
const { adapter } = createAdapter();
const agentAddress = privateKeyToAccount(readAgentKey()).address;

const DATA_DIR = new URL("../data", import.meta.url).pathname;
const ACTIVITY_LOG = `${DATA_DIR}/activity.jsonl`;

function readOwnerKey(): Hex {
  const file = process.env.OWNER_KEY_FILE;
  if (file && existsSync(file)) {
    const raw = readFileSync(file, "utf8");
    try {
      const parsed = JSON.parse(raw);
      const item = Array.isArray(parsed.data) ? parsed.data[0] : parsed;
      if (item?.private_key) return item.private_key as Hex;
    } catch {
      /* fall through */
    }
    return raw.trim() as Hex;
  }
  const envKey = process.env.OWNER_KEY;
  if (!envKey) throw new Error("Set OWNER_KEY_FILE or OWNER_KEY (the owner's test-only private key)");
  return envKey as Hex;
}

function parseAmount(value: unknown): bigint {
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "string") {
    if (/^\d+$/.test(value)) return BigInt(value);
    const [whole, frac = ""] = value.split(".");
    return BigInt(whole) * 1_000_000n + BigInt((frac + "000000").slice(0, 6));
  }
  throw new Error(`invalid amount: ${String(value)}`);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
}

async function listGrants(): Promise<unknown[]> {
  const client = publicClient(rpcUrl, chainId);
  const next = await nextGrantId(client, allowance);
  const out: unknown[] = [];
  for (let grantId = 0n; grantId < next; grantId++) {
    const grant = await readGrant(client, allowance, grantId);
    const payees = (await client.readContract({
      address: allowance,
      abi: allowanceAbi,
      functionName: "grantPayees",
      args: [grantId],
    })) as Address[];
    const orderIds = await listInvoiceOrderIds(client, allowance, grantId);
    const invoices = [];
    for (const orderId of orderIds) {
      const inv = await readInvoice(client, allowance, grantId, orderId);
      invoices.push({
        orderId,
        payee: inv.payee,
        amount: inv.amount.toString(),
        amountUsdc: (Number(inv.amount) / 1e6).toFixed(6),
        createdAt: inv.createdAt,
        settled: inv.settled,
        hspOrderId: inv.hspOrderId,
        settledBy: inv.settledBy,
        settledAt: inv.settledAt,
      });
    }
    out.push({
      grantId: grantId.toString(),
      owner: grant.owner,
      agent: grant.agent,
      perPaymentCap: grant.perPaymentCap.toString(),
      totalCap: grant.totalCap.toString(),
      spent: grant.spent.toString(),
      remaining: (grant.totalCap - grant.spent).toString(),
      expiresAt: grant.expiresAt,
      revoked: grant.revoked,
      payees,
      invoices,
    });
  }
  return out;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    if (req.method === "GET" && url.pathname === "/") {
      const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(html);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/status") {
      let hspReachable: boolean | null = null;
      let hspTools: string[] = [];
      if (adapterName === "real") {
        try {
          const tools = await (adapter as HspMcpClient).listTools();
          hspReachable = true;
          hspTools = tools.map((t) => t.name);
        } catch {
          hspReachable = false;
        }
      }
      send(res, 200, {
        adapter: adapterName,
        adapterNote:
          adapterName === "mock"
            ? "MOCK HSP adapter — no real HSP payment is made. Set HSP_ADAPTER=real to use the HSP MCP server."
            : "REAL HSP MCP server.",
        rpcUrl,
        chainId,
        allowance,
        allowanceUrl: explorerAddressUrl(chainId, allowance),
        agent: agentAddress,
        hspMcpUrl: mcpUrl,
        hspReachable,
        hspTools,
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/grants") {
      send(res, 200, await listGrants());
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/activity") {
      const lines = existsSync(ACTIVITY_LOG) ? readFileSync(ACTIVITY_LOG, "utf8").trim().split("\n").filter(Boolean) : [];
      send(res, 200, lines.slice(-200).map((l) => JSON.parse(l)));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/orders") {
      if (adapterName === "mock") {
        send(res, 200, await (adapter as MockHspAdapter).queryTxs());
      } else {
        send(res, 200, await (adapter as HspMcpClient).queryTxs({}));
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/grants") {
      const body = await readBody(req);
      const ownerKey = readOwnerKey();
      const owner = privateKeyToAccount(ownerKey);
      const wallet = walletClient(rpcUrl, chainId, ownerKey);
      const expiresAt = Math.floor(new Date(String(body.expiresAt ?? "")).getTime() / 1000);
      if (!expiresAt || expiresAt <= Date.now() / 1000) throw new Error("expiresAt must be a future date/time");
      const hash = await wallet.writeContract({
        address: allowance,
        abi: allowanceAbi,
        functionName: "createGrant",
        args: [
          body.agent as Address,
          parseAmount(body.perPaymentCap),
          parseAmount(body.totalCap),
          expiresAt,
          body.payees as Address[],
        ],
        account: owner,
      });
      const receipt = await publicClient(rpcUrl, chainId).waitForTransactionReceipt({ hash });
      send(res, 200, { txHash: hash, explorerUrl: explorerTxUrl(chainId, hash), blockNumber: receipt.blockNumber.toString() });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/invoices") {
      const body = await readBody(req);
      const ownerKey = readOwnerKey();
      const owner = privateKeyToAccount(ownerKey);
      const wallet = walletClient(rpcUrl, chainId, ownerKey);
      const orderId = (body.orderId as Hex | undefined) ?? keccak256(toHex(`${Date.now()}-${Math.random()}`));
      const hash = await wallet.writeContract({
        address: allowance,
        abi: allowanceAbi,
        functionName: "createInvoice",
        args: [
          BigInt(body.grantId as string),
          orderId,
          body.payee as Address,
          parseAmount(body.amount),
          String(body.memo ?? ""),
        ],
        account: owner,
      });
      const receipt = await publicClient(rpcUrl, chainId).waitForTransactionReceipt({ hash });
      send(res, 200, { orderId, txHash: hash, explorerUrl: explorerTxUrl(chainId, hash), blockNumber: receipt.blockNumber.toString() });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/settle") {
      const body = await readBody(req);
      await settleOne(adapter, adapterName, BigInt(body.grantId as string), body.orderId as Hex);
      const invoice = await readInvoice(publicClient(rpcUrl, chainId), allowance, BigInt(body.grantId as string), body.orderId as Hex);
      send(res, 200, { settled: invoice.settled, hspOrderId: invoice.hspOrderId });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/revoke") {
      const body = await readBody(req);
      const ownerKey = readOwnerKey();
      const owner = privateKeyToAccount(ownerKey);
      const wallet = walletClient(rpcUrl, chainId, ownerKey);
      const hash = await wallet.writeContract({
        address: allowance,
        abi: allowanceAbi,
        functionName: "revokeGrant",
        args: [BigInt(body.grantId as string)],
        account: owner,
      });
      const receipt = await publicClient(rpcUrl, chainId).waitForTransactionReceipt({ hash });
      send(res, 200, { txHash: hash, explorerUrl: explorerTxUrl(chainId, hash), blockNumber: receipt.blockNumber.toString() });
      return;
    }
    send(res, 404, { error: "not found" });
  } catch (err) {
    send(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, () => {
  console.log(`HSP Agent Allowance UI: http://localhost:${PORT}`);
  console.log(`adapter: ${adapterName} · chain ${chainId} · allowance ${allowance} · agent ${agentAddress}`);
});
