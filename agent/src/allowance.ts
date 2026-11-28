/**
 * On-chain reads + client-side enforcement for HSPAllowance.
 *
 * The contract is the final authority — every check here mirrors a contract check, so
 * the agent fails fast (before calling HSP) instead of discovering a revert after the
 * payment was already created. A compromised agent key can only ever spend what the
 * grants already allow, because the contract re-checks everything at record time.
 */
import {
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  createWalletClient,
  defineChain,
  formatUnits,
  http,
  parseAbiItem,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import abi from "./abi.json" with { type: "json" };

export const allowanceAbi = abi as unknown as Abi;

export interface Grant {
  owner: Address;
  agent: Address;
  perPaymentCap: bigint;
  totalCap: bigint;
  spent: bigint;
  expiresAt: number;
  revoked: boolean;
}

export interface Invoice {
  payee: Address;
  amount: bigint;
  createdAt: number;
  settled: boolean;
  hspOrderId: string;
  settledBy: Address;
  settledAt: number;
}

export function chainFor(chainId: number) {
  return defineChain({
    id: chainId,
    name: chainId === 133 ? "HSK Chain Testnet" : chainId === 177 ? "HSK Chain" : `Chain ${chainId}`,
    nativeCurrency: { name: "HSK", symbol: "HSK", decimals: 18 },
    rpcUrls: { default: { http: [process.env.RPC_URL ?? "https://testnet.hsk.xyz"] } },
  });
}

export function publicClient(rpcUrl: string, chainId: number) {
  return createPublicClient({ chain: chainFor(chainId), transport: http(rpcUrl) });
}

export function walletClient(rpcUrl: string, chainId: number, privateKey: Hex) {
  const account = privateKeyToAccount(privateKey);
  return createWalletClient({ account, chain: chainFor(chainId), transport: http(rpcUrl) });
}

export async function readGrant(client: PublicClient, allowance: Address, grantId: bigint): Promise<Grant> {
  const g = (await client.readContract({
    address: allowance,
    abi: allowanceAbi,
    functionName: "grantOf",
    args: [grantId],
  })) as unknown as Grant;
  return g;
}

export async function readInvoice(
  client: PublicClient,
  allowance: Address,
  grantId: bigint,
  orderId: Hex,
): Promise<Invoice> {
  return (await client.readContract({
    address: allowance,
    abi: allowanceAbi,
    functionName: "invoiceOf",
    args: [grantId, orderId],
  })) as unknown as Invoice;
}

export async function nextGrantId(client: PublicClient, allowance: Address): Promise<bigint> {
  return (await client.readContract({
    address: allowance,
    abi: allowanceAbi,
    functionName: "nextGrantId",
  })) as bigint;
}

export async function isActive(client: PublicClient, allowance: Address, grantId: bigint): Promise<boolean> {
  return (await client.readContract({
    address: allowance,
    abi: allowanceAbi,
    functionName: "isActive",
    args: [grantId],
  })) as boolean;
}

/** Mirror of the contract's pre-settlement checks. Returns a reason when NOT settleable. */
export function checkSettleable(grant: Grant, invoice: Invoice, nowSeconds: number): { ok: true } | { ok: false; reason: string } {
  if (grant.revoked) return { ok: false, reason: "grant revoked" };
  if (nowSeconds >= grant.expiresAt) return { ok: false, reason: "grant expired" };
  if (invoice.settled) return { ok: false, reason: "invoice already settled" };
  if (invoice.amount > grant.perPaymentCap) {
    return { ok: false, reason: `amount ${formatUnits(invoice.amount, 6)} exceeds per-payment cap ${formatUnits(grant.perPaymentCap, 6)}` };
  }
  if (grant.spent + invoice.amount > grant.totalCap) {
    return { ok: false, reason: `amount would exceed total cap (spent ${formatUnits(grant.spent, 6)} + ${formatUnits(invoice.amount, 6)} > ${formatUnits(grant.totalCap, 6)})` };
  }
  return { ok: true };
}

/** All InvoiceCreated events for one grant, chunked (HSK testnet eth_getLogs is range-limited). */
export async function listInvoiceOrderIds(
  client: PublicClient,
  allowance: Address,
  grantId: bigint,
  fromBlock = 0n,
): Promise<Hex[]> {
  const head = await client.getBlockNumber();
  const event = parseAbiItem(
    "event InvoiceCreated(uint256 indexed grantId, bytes32 indexed orderId, address indexed payee, uint256 amount, string memo)",
  );
  const ids: Hex[] = [];
  const CHUNK = 900n;
  let from = fromBlock;
  while (from <= head) {
    const to = from + CHUNK > head ? head : from + CHUNK;
    const logs = await client.getLogs({ address: allowance, event, args: { grantId }, fromBlock: from, toBlock: to });
    for (const log of logs) if (log.args.orderId) ids.push(log.args.orderId);
    from = to + 1n;
  }
  return ids;
}

export function explorerTxUrl(chainId: number, txHash: string): string {
  if (chainId === 133) return `https://testnet-explorer.hskchain.net/tx/${txHash}`;
  if (chainId === 177) return `https://hsk.blockscout.com/tx/${txHash}`;
  return txHash;
}

export function explorerAddressUrl(chainId: number, address: string): string {
  if (chainId === 133) return `https://testnet-explorer.hskchain.net/address/${address}`;
  if (chainId === 177) return `https://hsk.blockscout.com/address/${address}`;
  return address;
}
