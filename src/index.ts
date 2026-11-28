import { asObject, MarketData, MarketError } from "./market";
import { Env, Facilitator, paymentPayload, paymentRequired, paymentRequirements } from "./payment";

const SERVER = { name: "vn-market-mcp", version: "0.1.0" };
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const DISCLAIMER = "For informational purposes only, not financial advice. Prices may be delayed.";
const SYMBOL = /^[A-Z][A-Z0-9]{2,9}$/;
const CURRENCY = /^[A-Z]{3}$/;

class ArgumentsError extends Error {}

function code(value: unknown, pattern: RegExp, field: string) {
  if (typeof value !== "string" || !pattern.test(value.toUpperCase())) {
    throw new ArgumentsError(`Invalid ${field}`);
  }
  return value.toUpperCase();
}

type DataTool = {
  description: string;
  properties?: Record<string, unknown>;
  required?: string[];
  prepare: (args: Record<string, unknown>, market: MarketData, origin: string) => () => Promise<unknown>;
};

const paidTools = new Map<string, DataTool>([
  ["get_gold_prices", {
    description: "PNJ gold buy and sell prices in Ho Chi Minh City, in thousand VND per chỉ.",
    prepare: (_, market) => () => market.gold(),
  }],
  ["get_exchange_rates", {
    description: "Vietcombank cash buy, transfer buy and sell FX rates in VND.",
    properties: { currency: { type: "string", pattern: "^[A-Za-z]{3}$", description: "ISO currency code, e.g. USD" } },
    prepare: (args, market, origin) => {
      const currency = args.currency === undefined ? undefined : code(args.currency, CURRENCY, "currency");
      return () => market.exchangeRates(origin, currency);
    },
  }],
  ["get_stock_quote", {
    description: "Latest available Vietnam stock-board quotes from VPS (thousand VND per share).",
    properties: { symbols: {
      type: "array", minItems: 1, maxItems: 20, items: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9]{2,9}$" },
    } },
    required: ["symbols"],
    prepare: (args, market) => {
      if (!Array.isArray(args.symbols) || args.symbols.length < 1 || args.symbols.length > 20) {
        throw new ArgumentsError("symbols must contain 1–20 stock symbols");
      }
      const symbols = [...new Set(args.symbols.map((symbol) => code(symbol, SYMBOL, "stock symbol")))];
      return () => market.quotes(symbols);
    },
  }],
  ["get_stock_history", {
    description: "Daily Vietnam stock OHLCV history from Entrade (thousand VND per share).",
    properties: {
      symbol: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9]{2,9}$" },
      days: { type: "integer", minimum: 1, maximum: 365, default: 30, description: "Calendar days to look back" },
    },
    required: ["symbol"],
    prepare: (args, market) => {
      const symbol = code(args.symbol, SYMBOL, "stock symbol");
      const days = args.days === undefined ? 30 : args.days;
      if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 365) {
        throw new ArgumentsError("days must be an integer between 1 and 365");
      }
      return () => market.history(symbol, days);
    },
  }],
]);

const PRICING_TOOL = "pricing_info";
const listedTools = [
  { name: PRICING_TOOL, description: "Free: service pricing, payment instructions and current availability.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  ...[...paidTools].map(([name, tool]) => ({
    name,
    description: tool.description,
    inputSchema: {
      type: "object", properties: tool.properties ?? {}, additionalProperties: false,
      ...(tool.required ? { required: tool.required } : {}),
    },
  })),
];

function pricing(env: Env, resource: string) {
  return {
    protocol: "x402",
    x402Version: 1,
    asset: "USDC",
    network: "base",
    amountAtomic: env.PRICE_ATOMIC,
    decimals: 6,
    mode: env.FREE_MODE === "true" ? "free-preview"
      : paymentRequirements(env, resource, "") ? "paid" : "payments-not-configured",
    instructions: "Call a paid MCP tool. If HTTP 402 is returned, use an x402 v1 client to sign its Base USDC payment requirement and retry the same request with X-PAYMENT. A successful paid response includes X-PAYMENT-RESPONSE.",
    disclaimer: DISCLAIMER,
  };
}

type Id = string | number | null;

function rpcError(id: Id, code: number, message: string, status = 200) {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status });
}

function rpcResult(id: Id, result: unknown, headers?: Record<string, string>) {
  return Response.json({ jsonrpc: "2.0", id, result }, { headers: { "Cache-Control": "no-store", ...headers } });
}

function toolResult(content: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(content) }], structuredContent: content };
}

export function createWorker(fetcher: typeof fetch = fetch, fxCache?: Cache) {
  const market = new MarketData(fetcher, fxCache);
  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const resource = new URL("/mcp", url).href;
      if (request.method === "GET") {
        switch (url.pathname) {
          case "/health":
            return Response.json({ status: "ok" });
          case "/":
            return Response.json({
              ...SERVER, description: "Vietnam gold prices, FX rates and stock data via MCP.",
              mcp: resource, catalog: "/.well-known/x402", pricing: pricing(env, resource),
            });
          case "/.well-known/x402": {
            const plan = pricing(env, resource);
            return Response.json({
              ...plan,
              tools: [...paidTools].map(([name, tool]) => ({
                name, resource, description: tool.description,
                accepts: plan.mode === "paid" ? [paymentRequirements(env, resource, tool.description)] : [],
              })),
            });
          }
        }
      }
      if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
      const origin = request.headers.get("Origin");
      if (origin !== null && origin !== url.origin) return rpcError(null, -32000, "Origin not allowed", 403);
      if (request.method !== "POST") {
        return new Response("MCP is available via POST", { status: 405, headers: { Allow: "POST" } });
      }
      const version = request.headers.get("MCP-Protocol-Version");
      if (version && !VERSIONS.includes(version)) {
        return rpcError(null, -32600, "Unsupported MCP-Protocol-Version", 400);
      }

      let message: Record<string, unknown> | undefined;
      try {
        message = asObject(await request.json());
      } catch {
        return rpcError(null, -32700, "Parse error", 400);
      }
      const id = message?.id;
      if (message?.jsonrpc !== "2.0" || typeof message.method !== "string" ||
          (id !== undefined && typeof id !== "string" && typeof id !== "number")) {
        return rpcError(null, -32600, "Invalid request", 400);
      }
      if (id === undefined) return new Response(null, { status: 202 });
      if (message.params !== undefined && !asObject(message.params)) return rpcError(id, -32602, "Invalid params");
      const params = asObject(message.params) ?? {};
      switch (message.method) {
        case "initialize":
          if (typeof params.protocolVersion !== "string") return rpcError(id, -32602, "protocolVersion is required");
          return rpcResult(id, {
            protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[0],
            capabilities: { tools: {} }, serverInfo: SERVER, instructions: DISCLAIMER,
          });
        case "ping":
          return rpcResult(id, {});
        case "tools/list":
          return rpcResult(id, { tools: listedTools });
        case "tools/call":
          break;
        default:
          return rpcError(id, -32601, "Method not found");
      }

      const args = params.arguments === undefined ? {} : asObject(params.arguments);
      if (!args || typeof params.name !== "string") return rpcError(id, -32602, "Invalid tools/call params");
      if (params.name === PRICING_TOOL) {
        if (Object.keys(args).length) return rpcError(id, -32602, "pricing_info takes no arguments");
        return rpcResult(id, toolResult(pricing(env, resource)));
      }
      const tool = paidTools.get(params.name);
      if (!tool) return rpcError(id, -32602, "Unknown tool");
      if (Object.keys(args).some((key) => !Object.hasOwn(tool.properties ?? {}, key))) {
        return rpcError(id, -32602, "Unexpected tool argument");
      }
      let call: () => Promise<unknown>;
      try {
        call = tool.prepare(args, market, url.origin);
      } catch (error) {
        if (error instanceof ArgumentsError) return rpcError(id, -32602, error.message);
        throw error;
      }

      let facilitator: Facilitator | undefined;
      const requirements = env.FREE_MODE === "true" ? undefined : paymentRequirements(env, resource, tool.description);
      if (env.FREE_MODE !== "true") {
        if (!requirements) return rpcError(id, -32000, "Payments not configured", 503);
        const header = request.headers.get("X-PAYMENT");
        const payload = paymentPayload(header);
        if (!payload) return paymentRequired(requirements, header ? "Invalid X-PAYMENT" : "Payment required");
        try {
          facilitator = new Facilitator(env.FACILITATOR_URL, payload, requirements, fetcher);
          if (!await facilitator.verify()) return paymentRequired(requirements, "Payment verification failed");
        } catch {
          return rpcError(id, -32000, "Payment facilitator unavailable", 503);
        }
      }

      let result: unknown;
      try {
        result = await call();
      } catch (error) {
        return rpcResult(id, {
          isError: true,
          content: [{ type: "text", text: error instanceof MarketError ? error.message : "Market data unavailable" }],
        });
      }

      if (facilitator && requirements) {
        try {
          const receipt = await facilitator.settle();
          if (!receipt) return paymentRequired(requirements, "Payment settlement failed");
          return rpcResult(id, toolResult(result), { "X-PAYMENT-RESPONSE": receipt });
        } catch {
          return rpcError(id, -32000, "Payment settlement could not be confirmed", 503);
        }
      }
      return rpcResult(id, toolResult(result));
    },
  };
}

export default createWorker(fetch, typeof caches === "undefined" ? undefined : caches.default);
