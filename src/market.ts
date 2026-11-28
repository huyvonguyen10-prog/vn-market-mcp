const PNJ_URL = "https://edge-api.pnj.io/ecom-frontend/v1/get-gold-price?zone=00";
const FX_URL = "https://portal.vietcombank.com.vn/Usercontrols/TVPortal.TyGia/pXML.aspx";
const QUOTE_URL = "https://bgapidatafeed.vps.com.vn/getliststockdata/";
const HISTORY_URL = "https://services.entrade.com.vn/chart-api/v2/ohlcs/stock";
const FX_TTL = 300;

export class MarketError extends Error {}

export function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function field(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !/^-?[\d,]+(?:\.\d+)?$/.test(value)) return null;
  const number = Number(value.replaceAll(",", ""));
  return Number.isFinite(number) ? number : null;
}

export function parseGold(value: unknown) {
  const feed = asObject(value);
  if (!Array.isArray(feed?.data)) throw new MarketError("Invalid PNJ response");
  return {
    source: "PNJ",
    unit: "thousand VND per chỉ",
    branch: typeof feed.chinhanh === "string" ? feed.chinhanh : null,
    updatedAtVietnam: typeof feed.updateDate === "string" ? feed.updateDate : null,
    prices: feed.data.map((value: unknown) => {
      const row = asObject(value);
      if (typeof row?.masp !== "string" || typeof row.tensp !== "string") {
        throw new MarketError("Invalid PNJ price row");
      }
      return { code: row.masp, name: row.tensp, buy: field(row.giamua), sell: field(row.giaban) };
    }),
  };
}

function decodeXml(value: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity: string) => entities[entity]);
}

export function parseFx(xml: string) {
  const root = xml.match(/<ExrateList\b[^>]*>([\s\S]*?)<\/ExrateList>/);
  if (!root) throw new MarketError("Invalid Vietcombank XML");
  const rates = [...root[1].matchAll(/<Exrate\s+([^>]*?)\/\s*>/g)].map((match) => {
    const attrs = Object.fromEntries([...match[1].matchAll(/(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
      .map(([, key, double, single]) => [key, decodeXml(double ?? single).trim()]));
    if (!attrs.CurrencyCode || !attrs.CurrencyName) throw new MarketError("Invalid Vietcombank rate row");
    return {
      currency: attrs.CurrencyCode,
      name: attrs.CurrencyName,
      buy: field(attrs.Buy),
      transfer: field(attrs.Transfer),
      sell: field(attrs.Sell),
    };
  });
  if (!rates.length) throw new MarketError("Vietcombank returned no rates");
  return {
    source: "Vietcombank",
    unit: "VND per foreign currency unit",
    updatedAtVietnam: root[1].match(/<DateTime>([^<]+)<\/DateTime>/)?.[1]?.trim() ?? null,
    rates,
  };
}

export function parseQuotes(value: unknown, symbols: string[]) {
  if (!Array.isArray(value)) throw new MarketError("Invalid VPS response");
  const bySymbol = new Map(value.map((value: unknown) => {
    const row = asObject(value);
    if (typeof row?.sym !== "string") throw new MarketError("Invalid VPS quote row");
    return [row.sym, {
      symbol: row.sym,
      market: typeof row.marketId === "string" ? row.marketId : null,
      last: field(row.lastPrice),
      reference: field(row.r),
      open: field(row.openPrice),
      high: field(row.highPrice),
      low: field(row.lowPrice),
      changePercent: field(row.changePc),
    }] as const;
  }));
  return {
    source: "VPS",
    priceUnit: "thousand VND per share",
    quotes: symbols.flatMap((symbol) => {
      const quote = bySymbol.get(symbol);
      return quote ? [quote] : [];
    }),
    unavailableSymbols: symbols.filter((symbol) => !bySymbol.has(symbol)),
  };
}

export function parseHistory(value: unknown, symbol: string, days: number) {
  const feed = asObject(value);
  const timestamp = feed?.t;
  const columns = [feed?.o, feed?.h, feed?.l, feed?.c, feed?.v];
  if (!Array.isArray(timestamp) || !columns.every((column) =>
    Array.isArray(column) && column.length === timestamp.length)) {
    throw new MarketError("Invalid Entrade OHLCV response");
  }
  return {
    source: "Entrade",
    symbol,
    days,
    priceUnit: "thousand VND per share",
    volumeUnit: "shares",
    candles: timestamp.map((time: unknown, i) => {
      const [open, high, low, close, volume] = columns.map((column) => (column as unknown[])[i]);
      if (typeof time !== "number" || !Number.isSafeInteger(time) ||
        ![open, high, low, close, volume].every((number) => typeof number === "number" && Number.isFinite(number))) {
        throw new MarketError("Invalid Entrade candle");
      }
      return { unixTime: time, open, high, low, close, volume };
    }),
  };
}

type FxFeed = ReturnType<typeof parseFx>;

export class MarketData {
  private fx?: { value: Promise<FxFeed>; expiresAt: number };

  constructor(
    private readonly fetcher: typeof fetch = fetch,
    private readonly fxCache?: Cache,
  ) {}

  private async upstream(url: string, source: string): Promise<Response> {
    const fetcher = this.fetcher;
    const response = await fetcher(url, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new MarketError(`${source} returned HTTP ${response.status}`);
    return response;
  }

  async gold() {
    return parseGold(await (await this.upstream(PNJ_URL, "PNJ")).json());
  }

  private async loadFx(cacheKey: string): Promise<FxFeed> {
    const cached = await this.fxCache?.match(cacheKey).catch(() => undefined);
    if (cached) return cached.json<FxFeed>();
    const feed = parseFx(await (await this.upstream(FX_URL, "Vietcombank")).text());
    await this.fxCache?.put(cacheKey, Response.json(feed, {
      headers: { "Cache-Control": `public, max-age=${FX_TTL}` },
    })).catch(() => undefined);
    return feed;
  }

  async exchangeRates(origin: string, currency?: string) {
    if (!this.fx || Date.now() >= this.fx.expiresAt) {
      this.fx = {
        value: this.loadFx(new URL("/__cache/vietcombank-rates", origin).href),
        expiresAt: Date.now() + FX_TTL * 1_000,
      };
    }
    const feed = await this.fx.value;
    return currency ? { ...feed, rates: feed.rates.filter((rate) => rate.currency === currency) } : feed;
  }

  async quotes(symbols: string[]) {
    const data = await this.upstream(QUOTE_URL + symbols.join(","), "VPS");
    return parseQuotes(await data.json(), symbols);
  }

  async history(symbol: string, days: number) {
    const to = Math.floor(Date.now() / 1_000);
    const query = new URLSearchParams({
      from: String(to - days * 86_400), to: String(to), symbol, resolution: "1D",
    });
    const data = await this.upstream(`${HISTORY_URL}?${query}`, "Entrade");
    return parseHistory(await data.json(), symbol, days);
  }
}
