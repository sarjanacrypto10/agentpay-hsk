/**
 * Mock HSP adapter — a clearly-labelled stand-in for the real HSP MCP server.
 *
 * Used when the HSP QA endpoint is unreachable (it is, from this VM, since 28 Nov 2026).
 * It implements the exact same interface the agent uses against the real MCP client, so
 * the full allowance → order → settle → record flow can be demonstrated end-to-end
 * locally. Every order it returns is tagged `adapter: "mock"` and every log line says
 * MOCK, so mock activity can never be mistaken for a real HSP payment.
 *
 * Lifecycle (deterministic, no timers): an order is "created", the first status check
 * reports "processing", the second and later report "settled". Cancel moves it to
 * "cancelled" (a settled order cannot be cancelled).
 */
import type { CanonicalOrder, HspOrderResult } from "./mcp.js";

export interface MockOrder {
  orderId: string;
  status: "created" | "processing" | "settled" | "cancelled" | "failed";
  amount: string;
  currency: string;
  merchant: string;
  reference: string;
  description?: string;
  checks: number;
  createdAt: string;
}

export class MockHspAdapter {
  readonly adapter = "mock" as const;
  private orders = new Map<string, MockOrder>();
  private n = 0;

  async createOrder(order: CanonicalOrder): Promise<HspOrderResult> {
    this.n += 1;
    const orderId = `mock-hsp-${String(this.n).padStart(4, "0")}`;
    const rec: MockOrder = {
      orderId,
      status: "created",
      amount: order.amount,
      currency: order.currency,
      merchant: order.merchant,
      reference: order.orderId,
      description: order.description,
      checks: 0,
      createdAt: new Date().toISOString(),
    };
    this.orders.set(orderId, rec);
    return {
      orderId,
      status: rec.status,
      raw: { ...rec, adapter: "mock", mock: true },
      adapter: "mock",
    };
  }

  async getOrderStatus(orderId: string): Promise<{ status: string; raw: unknown }> {
    const rec = this.orders.get(orderId);
    if (!rec) throw new Error(`MOCK HSP: unknown order ${orderId}`);
    if (rec.status === "created") rec.status = "processing";
    else if (rec.status === "processing") rec.status = "settled";
    rec.checks += 1;
    return { status: rec.status, raw: { ...rec, adapter: "mock", mock: true } };
  }

  async cancelOrder(orderId: string): Promise<{ status: string; raw: unknown }> {
    const rec = this.orders.get(orderId);
    if (!rec) throw new Error(`MOCK HSP: unknown order ${orderId}`);
    if (rec.status === "settled") throw new Error(`MOCK HSP: order ${orderId} already settled, cannot cancel`);
    rec.status = "cancelled";
    return { status: rec.status, raw: { ...rec, adapter: "mock", mock: true } };
  }

  async queryTxs(): Promise<unknown> {
    return {
      adapter: "mock",
      mock: true,
      orders: [...this.orders.values()],
    };
  }
}
