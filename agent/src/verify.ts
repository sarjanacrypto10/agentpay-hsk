/** Verify on-chain allowance state (used by the E2E script and the demo).
 *   npx tsx src/verify.ts <allowance> <grantId> <orderId>
 * Prints grant + invoice as JSON. Exits non-zero if the invoice is not settled. */
import { publicClient, readGrant, readInvoice } from "./allowance.js";

const [allowance, grantIdStr, orderId] = process.argv.slice(2);
if (!allowance || grantIdStr === undefined || !orderId) {
  console.error("usage: npx tsx src/verify.ts <allowance> <grantId> <orderId>");
  process.exit(2);
}
const rpcUrl = process.env.RPC_URL ?? "https://testnet.hsk.xyz";
const chainId = Number(process.env.CHAIN_ID ?? 133);
const client = publicClient(rpcUrl, chainId);
const grantId = BigInt(grantIdStr);
const grant = await readGrant(client, allowance as `0x${string}`, grantId);
const invoice = await readInvoice(client, allowance as `0x${string}`, grantId, orderId as `0x${string}`);
const out = {
  grant: {
    owner: grant.owner,
    agent: grant.agent,
    perPaymentCap: grant.perPaymentCap.toString(),
    totalCap: grant.totalCap.toString(),
    spent: grant.spent.toString(),
    remaining: (grant.totalCap - grant.spent).toString(),
    expiresAt: grant.expiresAt,
    revoked: grant.revoked,
  },
  invoice: {
    orderId,
    payee: invoice.payee,
    amount: invoice.amount.toString(),
    createdAt: invoice.createdAt,
    settled: invoice.settled,
    hspOrderId: invoice.hspOrderId,
    settledBy: invoice.settledBy,
    settledAt: invoice.settledAt,
  },
};
console.log(JSON.stringify(out, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
process.exit(invoice.settled ? 0 : 1);
