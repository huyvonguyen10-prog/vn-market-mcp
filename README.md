# Vietnam Market MCP

A stateless Streamable HTTP MCP server for Vietnam gold, exchange rates and listed stock data. Connect to `https://<worker-host>/mcp`. Initialization, tool discovery, health checks and the pricing tool are free.

| Tool | Input | Data and units |
| --- | --- | --- |
| `get_gold_prices` | none | [PNJ](https://www.pnj.com.vn/blog/gia-vang/) Ho Chi Minh City board; thousand VND per **chỉ** (3.75 g), not per lượng (10 chỉ). |
| `get_exchange_rates` | optional `currency`, e.g. `"USD"` | [Vietcombank](https://portal.vietcombank.com.vn/Usercontrols/TVPortal.TyGia/pXML.aspx) cash buy, transfer buy and sell rates in VND per foreign currency unit. The full feed is cached for at least five minutes per cache location. |
| `get_stock_quote` | `symbols`, 1–20 tickers | [VPS](https://bgapidatafeed.vps.com.vn/getliststockdata/FPT,VNM) latest available quote; thousand VND per share. Missing tickers are listed separately. |
| `get_stock_history` | `symbol`, optional `days` (1–365, default 30) | [Entrade](https://services.entrade.com.vn) daily OHLCV for the given calendar lookback; thousand VND per share, volume in shares and timestamps in Unix seconds. |
| `pricing_info` | none | Free pricing and payment instructions, including whether payments are active. |

There is no guarantee of real-time updates. A `null` field means the provider did not supply a usable value.

## Payment

Each successful data tool invocation costs **0.01 USDC on Base mainnet** by default (10,000 atomic units); an empty but valid result is still a successful call. Configure `PRICE_ATOMIC` to change the price. This server uses **x402 v1**, `exact`, `base`, with USDC contract `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`.

1. POST an MCP `tools/call` request to `/mcp`. The server returns HTTP 402 with `accepts` containing the exact payment requirements.
2. Use an x402 **v1** client with a signer funded with Base USDC (for example, the legacy `x402-fetch@1` client) to accept only your expected USDC asset, network, payee and price. It signs the requirement and retries the same MCP request with `X-PAYMENT` containing the base64 payment payload. An ordinary MCP client that doesn't handle HTTP 402 needs an x402-enabled transport to use the paid tools.
3. On success, the MCP result is returned with a base64 `X-PAYMENT-RESPONSE` settlement receipt. Upstream tool errors aren't settled. If settlement status is unknown, check your wallet's transaction history before authorizing a new payment.

`GET /` describes the service, `GET /.well-known/x402` exposes the paid-tool catalog, and `GET /health` reports liveness.

## Run locally

Requires Node.js 22 or newer.

```sh
npm ci
npm run check
npm run dev -- --var FREE_MODE:true
```

```sh
curl -sS http://localhost:8787/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'

curl -sS http://localhost:8787/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_exchange_rates","arguments":{"currency":"USD"}}}'
```

## Deploy to Cloudflare Workers

1. Log in with `npx wrangler login`. A Workers.dev HTTPS hostname or a custom domain supplies a stable endpoint.
2. For a no-payment preview, run `npm run deploy -- --var FREE_MODE:true`. **Anyone with the URL can call tools without payment while free mode is on.** Let the owner try the HTTPS `/mcp` endpoint before submitting to AgentShare.
3. For paid deployment, keep `FREE_MODE = "false"` and set `PAY_TO` to the owner's confirmed **Base USDC** recipient address using `npm run deploy -- --var PAY_TO:<confirmed-address>`. An empty or invalid address disables paid calls; there is no fallback. Keep `FACILITATOR_URL` on the trusted HTTPS facilitator configured in `wrangler.toml`.
4. Verify charging before submitting the stable `https://<worker-host>/mcp` URL to [AgentShare](https://agentshare.dev/). The registry lists the service; payments are handled by this MCP server.

Before selling access, confirm commercial-use and redistribution permissions for all data providers and check their rate limits; Vietcombank's documented five-minute fetch cadence is not enforced globally by the regional Cloudflare cache.

**Disclaimer:** For informational purposes only, not financial advice.
