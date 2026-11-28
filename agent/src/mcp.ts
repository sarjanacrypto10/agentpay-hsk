/**
 * Minimal MCP (Model Context Protocol) client over streamable HTTP, written for the
 * HSP (HashKey Settlement Platform) MCP server used by the HSK Chain Horizon hackathon.
 *
 * The HSP tool parameter schemas are NOT published anywhere public, so this client is
 * schema-first: it calls tools/list at runtime, reads each tool's inputSchema, and maps
 * our canonical order fields onto the real schema by name. If a required property has
 * no known synonym, it fails loudly with the property name instead of guessing.
 *
 * Tools (per the DoraHacks Agentic Payment Guide):
 *   hsp_create_order, hsp_get_order_status, hsp_cancel_order, hsp_query_txs
 */
export class HspError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "HspError";
  }
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: { type?: string; properties?: Record<string, unknown>; required?: string[] };
}

export interface CanonicalOrder {
  /** Decimal amount in the payment currency, e.g. "5.00" */
  amount: string;
  /** ISO currency, e.g. "USDC" */
  currency: string;
  /** Merchant / receiving agent label or address */
  merchant: string;
  /** Our invoice order id (hex) — used as the external reference / idempotency key */
  orderId: string;
  /** Free-text memo */
  description?: string;
}

export interface HspOrderResult {
  /** HSP's order id (the receipt). */
  orderId: string;
  status: string;
  raw: unknown;
  /** "hsp" = real HSP MCP server, "mock" = local mock adapter (never a real payment). */
  adapter: "hsp" | "mock";
}

/** Synonyms for canonical fields, matched case-insensitively against schema property names. */
const SYNONYMS: Record<keyof Omit<CanonicalOrder, "description">, string[]> = {
  amount: ["amount", "total_amount", "totalamount", "payment_amount", "paymentamount", "value", "price"],
  currency: ["currency", "ccy", "token", "currency_code", "currencycode"],
  merchant: ["merchant", "merchant_name", "merchantname", "merchant_id", "merchantid", "payee", "recipient", "seller", "seller_name", "receiver", "to"],
  orderId: ["order_id", "orderid", "reference", "merchant_order_id", "merchantorderid", "external_order_id", "externalorderid", "client_order_id", "idempotency_key", "idempotencykey", "idempotencykey"],
};

function pickArg(
  schema: McpTool["inputSchema"],
  canonical: CanonicalOrder,
): Record<string, unknown> {
  const props = schema?.properties ?? {};
  const required: string[] = schema?.required ?? [];
  const args: Record<string, unknown> = {};
  const used = new Set<string>();

  const byName = (names: string[]): string | undefined => {
    const lower = Object.keys(props).map((p) => [p, p.toLowerCase()] as const);
    for (const n of names) {
      const hit = lower.find(([, l]) => l === n.toLowerCase());
      if (hit) return hit[0];
    }
    return undefined;
  };

  const mapField = (key: keyof typeof SYNONYMS, value: string) => {
    const prop = byName(SYNONYMS[key]);
    if (prop) {
      args[prop] = value;
      used.add(prop);
    }
  };
  mapField("amount", canonical.amount);
  mapField("currency", canonical.currency);
  mapField("merchant", canonical.merchant);
  mapField("orderId", canonical.orderId);
  if (canonical.description) {
    const descProp = byName(["description", "memo", "note", "remark", "order_desc", "product_desc"]);
    if (descProp) args[descProp] = canonical.description;
  }

  // Any required property we could not map is a hard error — never guess money fields.
  const missing = required.filter((r) => !(r in args) && !used.has(r));
  if (missing.length > 0) {
    throw new HspError(
      `hsp_create_order requires properties this client cannot map: ${missing.join(", ")}. ` +
        `Known schema properties: ${Object.keys(props).join(", ") || "(none)"}. ` +
        `Update SYNONYMS in mcp.ts once the real schema is visible.`,
    );
  }
  return args;
}

export class HspMcpClient {
  private id = 0;
  private initialized = false;
  private tools: McpTool[] | null = null;

  constructor(
    private readonly endpoint: string,
    private readonly timeoutMs = 15_000,
  ) {}

  private async post(body: unknown): Promise<unknown> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new HspError(`HSP MCP HTTP ${res.status}: ${text.slice(0, 300)}`);
      // Streamable HTTP may return SSE: take the last `data:` JSON payload.
      const ctype = res.headers.get("content-type") ?? "";
      if (ctype.includes("text/event-stream")) {
        const datas = text
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .filter((d) => d && d !== "[DONE]");
        if (datas.length === 0) throw new HspError("HSP MCP returned an empty SSE stream");
        return JSON.parse(datas[datas.length - 1]);
      }
      return JSON.parse(text);
    } catch (err) {
      if (err instanceof HspError) throw err;
      if ((err as Error).name === "AbortError") {
        throw new HspError(`HSP MCP request timed out after ${this.timeoutMs}ms (${this.endpoint})`, err);
      }
      throw new HspError(`HSP MCP request failed: ${(err as Error).message}`, err);
    } finally {
      clearTimeout(timer);
    }
  }

  private async rpc(method: string, params: unknown): Promise<unknown> {
    const res = (await this.post({ jsonrpc: "2.0", id: ++this.id, method, params })) as {
      result?: unknown;
      error?: { code: number; message: string };
    };
    if (res.error) throw new HspError(`HSP MCP ${method} error ${res.error.code}: ${res.error.message}`);
    return res.result;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await this.rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "hsp-agent-allowance", version: "0.1.0" },
    });
    // Fire-and-forget per spec; some servers answer 202 with no body, which is fine.
    try {
      await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    } catch {
      /* notification failures are non-fatal */
    }
    this.initialized = true;
  }

  async listTools(): Promise<McpTool[]> {
    await this.initialize();
    if (this.tools) return this.tools;
    const result = (await this.rpc("tools/list", {})) as { tools?: McpTool[] };
    this.tools = result.tools ?? [];
    return this.tools;
  }

  private async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.initialize();
    const result = (await this.rpc("tools/call", { name, arguments: args })) as {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
    };
    if (result.isError) {
      const text = result.content?.map((c) => c.text ?? "").join(" ") ?? "";
      throw new HspError(`HSP tool ${name} returned an error: ${text.slice(0, 500)}`);
    }
    // Content is usually [{type:"text", text:"{...json...}"}].
    const texts = (result.content ?? []).map((c) => c.text ?? "").filter(Boolean);
    if (texts.length === 0) return result;
    const joined = texts.join("\n");
    try {
      return JSON.parse(joined);
    } catch {
      return joined;
    }
  }

  private static extractOrderId(payload: unknown): string {
    if (typeof payload === "string") {
      try {
        return HspMcpClient.extractOrderId(JSON.parse(payload));
      } catch {
        return payload;
      }
    }
    if (payload && typeof payload === "object") {
      const o = payload as Record<string, unknown>;
      for (const key of ["orderId", "order_id", "id", "orderNo", "order_no"]) {
        if (typeof o[key] === "string" && o[key]) return o[key] as string;
      }
      // Some servers nest the order under `data` or `order`.
      for (const key of ["data", "order", "result"]) {
        if (o[key] && typeof o[key] === "object") {
          try {
            return HspMcpClient.extractOrderId(o[key]);
          } catch {
            /* keep looking */
          }
        }
      }
    }
    throw new HspError(`Could not find an order id in HSP create-order response: ${JSON.stringify(payload)?.slice(0, 500)}`);
  }

  private static extractStatus(payload: unknown): string {
    if (typeof payload === "string") return payload;
    if (payload && typeof payload === "object") {
      const o = payload as Record<string, unknown>;
      for (const key of ["status", "state", "orderStatus", "order_status"]) {
        if (typeof o[key] === "string") return o[key] as string;
      }
      for (const key of ["data", "order", "result"]) {
        if (o[key] && typeof o[key] === "object") return HspMcpClient.extractStatus(o[key]);
      }
    }
    return "unknown";
  }

  async createOrder(order: CanonicalOrder): Promise<HspOrderResult> {
    const tools = await this.listTools();
    const tool = tools.find((t) => t.name === "hsp_create_order");
    if (!tool) {
      throw new HspError(
        `hsp_create_order not offered by this HSP MCP server. Tools offered: ${tools.map((t) => t.name).join(", ") || "(none)"}`,
      );
    }
    const args = pickArg(tool.inputSchema, order);
    const raw = await this.callTool("hsp_create_order", args);
    return { orderId: HspMcpClient.extractOrderId(raw), status: HspMcpClient.extractStatus(raw), raw, adapter: "hsp" };
  }

  async getOrderStatus(orderId: string): Promise<{ status: string; raw: unknown }> {
    const tools = await this.listTools();
    const tool = tools.find((t) => t.name === "hsp_get_order_status");
    if (!tool) throw new HspError("hsp_get_order_status not offered by this HSP MCP server");
    const args: Record<string, unknown> = {};
    const props = Object.keys(tool.inputSchema?.properties ?? {});
    const idProp = props.find((p) => /order/i.test(p) && /id|no/i.test(p)) ?? props[0];
    if (idProp) args[idProp] = orderId;
    const raw = await this.callTool("hsp_get_order_status", args);
    return { status: HspMcpClient.extractStatus(raw), raw };
  }

  async cancelOrder(orderId: string): Promise<{ status: string; raw: unknown }> {
    const tools = await this.listTools();
    const tool = tools.find((t) => t.name === "hsp_cancel_order");
    if (!tool) throw new HspError("hsp_cancel_order not offered by this HSP MCP server");
    const props = Object.keys(tool.inputSchema?.properties ?? {});
    const idProp = props.find((p) => /order/i.test(p) && /id|no/i.test(p)) ?? props[0];
    const args: Record<string, unknown> = {};
    if (idProp) args[idProp] = orderId;
    const raw = await this.callTool("hsp_cancel_order", args);
    return { status: HspMcpClient.extractStatus(raw), raw };
  }

  async queryTxs(params: Record<string, unknown> = {}): Promise<unknown> {
    const tools = await this.listTools();
    const tool = tools.find((t) => t.name === "hsp_query_txs");
    if (!tool) throw new HspError("hsp_query_txs not offered by this HSP MCP server");
    return this.callTool("hsp_query_txs", params);
  }
}
