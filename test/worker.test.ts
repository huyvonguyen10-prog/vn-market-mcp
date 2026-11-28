import { describe, expect, it, vi } from "vitest";
import { createWorker } from "../src/index";
import type { Env } from "../src/payment";

const baseUrl = "https://market.example";
const env: Env = {
  PAY_TO: "",
  PRICE_ATOMIC: "10000",
  FACILITATOR_URL: "https://facilitator.example",
  FREE_MODE: "false",
};
const paidEnv = { ...env, PAY_TO: "0x0000000000000000000000000000000000000001" };
const freeEnv = { ...env, FREE_MODE: "true" };
const gold = { chinhanh: "hochiminh", updateDate: "28/11/2026 09:08:35",
  data: [{ masp: "SJC", tensp: "Vàng miếng", giamua: 13100, giaban: 13600 }] };
const payment = {
  x402Version: 1, scheme: "exact", network: "base", payload: { test: true },
};
const receipt = { success: true, network: "base", transaction: "test-transaction" };
const paymentHeaders = { "X-PAYMENT": btoa(JSON.stringify(payment)) };

function rpc(method: string, params?: unknown, headers?: Record<string, string>) {
  return new Request(baseUrl + "/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
}

function goldCall(headers?: Record<string, string>) {
  return rpc("tools/call", { name: "get_gold_prices" }, headers);
}

describe("MCP transport", () => {
  it("negotiates versions, lists tools and serves free discovery", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const worker = createWorker(fetcher);
    const initialized = await worker.fetch(rpc("initialize", { protocolVersion: "2025-06-18" }), env);
    expect(await initialized.json()).toMatchObject({
      id: 7, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
    });
    const listed = await worker.fetch(rpc("tools/list"), env);
    expect(await listed.json()).toMatchObject({ result: { tools: [
      { name: "pricing_info" }, { name: "get_gold_prices" }, { name: "get_exchange_rates" },
      { name: "get_stock_quote" }, { name: "get_stock_history" },
    ] } });
    expect(await (await worker.fetch(rpc("ping"), env)).json()).toMatchObject({ result: {} });
    const pricing = await worker.fetch(rpc("tools/call", { name: "pricing_info" }), env);
    expect(await pricing.json()).toMatchObject({ result: { structuredContent: { mode: "payments-not-configured" } } });
    expect(await (await worker.fetch(new Request(baseUrl), env)).json()).toMatchObject({ mcp: baseUrl + "/mcp" });
    expect(await (await worker.fetch(new Request(baseUrl + "/health"), env)).json()).toEqual({ status: "ok" });
    const catalog = await worker.fetch(new Request(baseUrl + "/.well-known/x402"), paidEnv);
    expect(await catalog.json()).toMatchObject({
      mode: "paid",
      tools: expect.arrayContaining([{ name: "get_gold_prices", resource: baseUrl + "/mcp",
        description: expect.any(String), accepts: [expect.objectContaining({ maxAmountRequired: "10000" })] }]),
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("accepts notifications without doing tool work and rejects unsupported HTTP methods", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const worker = createWorker(fetcher);
    const notification = await worker.fetch(new Request(baseUrl + "/mcp", {
      method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    }), env);
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe("");
    const listener = await worker.fetch(new Request(baseUrl + "/mcp"), env);
    expect(listener.status).toBe(405);
    expect(listener.headers.get("Allow")).toBe("POST");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects bad JSON, foreign origin, malformed arguments and unknown methods", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const worker = createWorker(fetcher);
    const bad = await worker.fetch(new Request(baseUrl + "/mcp", { method: "POST", body: "{" }), env);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ id: null, error: { code: -32700 } });
    expect((await worker.fetch(rpc("ping", undefined, { Origin: "https://other.example" }), env)).status).toBe(403);
    expect((await worker.fetch(rpc("ping", undefined, { "MCP-Protocol-Version": "bad" }), env)).status).toBe(400);
    expect(await (await worker.fetch(rpc("unknown"), env)).json()).toMatchObject({ error: { code: -32601 } });
    const invalid = await worker.fetch(rpc("tools/call", { name: "get_stock_quote", arguments: { symbols: [] } }), env);
    expect(await invalid.json()).toMatchObject({ error: { code: -32602 } });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("x402 tool gating", () => {
  it("fails closed without a payout address unless explicit free preview is enabled", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(gold));
    const worker = createWorker(fetcher);
    const unconfigured = await worker.fetch(goldCall(), env);
    expect(unconfigured.status).toBe(503);
    expect(await unconfigured.json()).toMatchObject({ error: { message: "Payments not configured" } });
    expect(fetcher).not.toHaveBeenCalled();
    const preview = await worker.fetch(goldCall(), freeEnv);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ result: { structuredContent: { prices: [{ buy: 13100 }] } } });
    expect(preview.headers.has("X-PAYMENT-RESPONSE")).toBe(false);
  });

  it("returns standard Base USDC requirements for a missing or malformed payment", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const worker = createWorker(fetcher);
    const unpaid = await worker.fetch(goldCall(), paidEnv);
    expect(unpaid.status).toBe(402);
    expect(await unpaid.json()).toMatchObject({
      x402Version: 1, error: "Payment required", accepts: [{
        scheme: "exact", network: "base", resource: baseUrl + "/mcp",
        maxAmountRequired: "10000", payTo: paidEnv.PAY_TO, mimeType: "application/json",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", maxTimeoutSeconds: 60,
        extra: { name: "USD Coin", version: "2" },
      }],
    });
    expect((await worker.fetch(goldCall({ "X-PAYMENT": "bad!" }), paidEnv)).status).toBe(402);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("verifies before retrieving data, settles before releasing it, and emits a receipt", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ isValid: true }))
      .mockResolvedValueOnce(Response.json(gold))
      .mockResolvedValueOnce(Response.json(receipt));
    const response = await createWorker(fetcher).fetch(goldCall(paymentHeaders), paidEnv);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { structuredContent: { source: "PNJ" } } });
    expect(JSON.parse(atob(response.headers.get("X-PAYMENT-RESPONSE")!))).toEqual(receipt);
    const [verify, market, settle] = fetcher.mock.calls;
    expect(verify[0]).toBe(env.FACILITATOR_URL + "/verify");
    expect(market[0]).toContain("edge-api.pnj.io");
    expect(settle[0]).toBe(env.FACILITATOR_URL + "/settle");
    expect(verify[1]?.body).toBe(settle[1]?.body);
    expect(JSON.parse(String(verify[1]?.body))).toMatchObject({
      x402Version: 1, paymentPayload: payment, paymentRequirements: { payTo: paidEnv.PAY_TO },
    });
  });

  it.each([
    ["rejected verification", [() => Response.json({ isValid: false }, { status: 402 })], 402],
    ["facilitator outage", [() => new Response("timeout", { status: 503 })], 503],
    ["rejected settlement", [
      () => Response.json({ isValid: true }), () => Response.json(gold),
      () => Response.json({ success: false }, { status: 402 }),
    ], 402],
    ["unconfirmed settlement", [
      () => Response.json({ isValid: true }), () => Response.json(gold), () => Response.json({ success: true }),
    ], 503],
  ] as const)("does not release market data after %s", async (_label, replies, status) => {
    const fetcher = vi.fn<typeof fetch>();
    for (const reply of replies) fetcher.mockResolvedValueOnce(reply());
    const response = await createWorker(fetcher).fetch(goldCall(paymentHeaders), paidEnv);
    expect(response.status).toBe(status);
    expect(response.headers.has("X-PAYMENT-RESPONSE")).toBe(false);
    expect(JSON.stringify(await response.json())).not.toContain("structuredContent");
    expect(fetcher).toHaveBeenCalledTimes(replies.length);
  });

  it("does not settle when an upstream tool fails after verification", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ isValid: true }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    const response = await createWorker(fetcher).fetch(goldCall(paymentHeaders), paidEnv);
    expect(await response.json()).toMatchObject({
      result: { isError: true, content: [{ text: "PNJ returned HTTP 500" }] },
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
