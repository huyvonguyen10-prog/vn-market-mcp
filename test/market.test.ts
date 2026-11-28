import { describe, expect, it, vi } from "vitest";
import { MarketData, parseFx, parseGold, parseHistory, parseQuotes } from "../src/market";

const origin = "https://market.example";
const fxXml = `<!-- For reference only -->
<ExrateList><DateTime>11/28/2026 2:37:17 PM</DateTime>
<Exrate CurrencyCode="USD" CurrencyName="US &amp; DOLLAR  " Buy="-" Transfer="25,000.12" Sell="25,100" />
<Exrate CurrencyCode="JPY" CurrencyName="YEN" Buy="155" Transfer="157" Sell="160" />
</ExrateList>`;

describe("market feed parsing", () => {
  it("retains spot-gold units and distinguishes unavailable prices from zero", () => {
    const feed = { chinhanh: "hochiminh", updateDate: "28/11/2026 09:08:35",
      data: [{ masp: "RAW_9999", tensp: "Vàng nguyên liệu", giamua: 11800, giaban: "" }] };
    expect(parseGold(feed)).toEqual({
      source: "PNJ", branch: "hochiminh", updatedAtVietnam: "28/11/2026 09:08:35",
      unit: "thousand VND per chỉ",
      prices: [{ code: "RAW_9999", name: "Vàng nguyên liệu", buy: 11800, sell: null }],
    });
    expect(parseGold({ data: [] }).prices).toEqual([]);
    expect(() => parseGold({ data: [null] })).toThrow("Invalid PNJ price row");
  });

  it("parses VCB currency codes, XML entities, formatted money and missing fields", () => {
    expect(parseFx(fxXml)).toMatchObject({ source: "Vietcombank", updatedAtVietnam: "11/28/2026 2:37:17 PM",
      rates: [{ currency: "USD", name: "US & DOLLAR", buy: null, transfer: 25000.12, sell: 25100 },
        { currency: "JPY", buy: 155 }] });
    expect(() => parseFx("<ExrateList></ExrateList>")).toThrow("Vietcombank returned no rates");
    expect(() => parseFx("<html>upstream error</html>")).toThrow("Invalid Vietcombank XML");
  });

  it("normalizes quote data and reports missing symbols", () => {
    expect(parseQuotes([{ sym: "FPT", marketId: "STO", lastPrice: 44.6, r: 43.5,
      openPrice: "43.8", highPrice: "45.3", lowPrice: "43.75", changePc: "2.53" }], ["FPT", "ZZZ"])).toEqual({
      source: "VPS", priceUnit: "thousand VND per share", unavailableSymbols: ["ZZZ"],
      quotes: [{ symbol: "FPT", market: "STO", last: 44.6, reference: 43.5,
        open: 43.8, high: 45.3, low: 43.75, changePercent: 2.53 }],
    });
    expect(parseQuotes([], ["FPT"])).toMatchObject({ quotes: [], unavailableSymbols: ["FPT"] });
    expect(() => parseQuotes({}, ["FPT"])).toThrow("Invalid VPS response");
  });

  it("aligns OHLCV data and rejects mismatched columns", () => {
    const feed = { t: [1762826400], o: [83.98], h: [84.93], l: [83.37], c: [83.37], v: [6624200] };
    expect(parseHistory(feed, "FPT", 10)).toMatchObject({
      source: "Entrade", symbol: "FPT", days: 10, volumeUnit: "shares",
      candles: [{ unixTime: 1762826400, open: 83.98, high: 84.93, low: 83.37, close: 83.37, volume: 6624200 }],
    });
    expect(parseHistory({ t: [], o: [], h: [], l: [], c: [], v: [] }, "FPT", 1).candles).toEqual([]);
    expect(() => parseHistory({ ...feed, c: [] }, "FPT", 10)).toThrow("Invalid Entrade OHLCV response");
  });
});

describe("FX caching", () => {
  it("shares the cached feed among currency filters for at least five minutes", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try {
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(fxXml));
      const market = new MarketData(fetcher);
      const [usd, jpy, noMatch] = await Promise.all([
        market.exchangeRates(origin, "USD"),
        market.exchangeRates(origin, "JPY"),
        market.exchangeRates(origin, "ZZZ"),
      ]);
      expect(usd.rates.map((rate) => rate.currency)).toEqual(["USD"]);
      expect(jpy.rates.map((rate) => rate.currency)).toEqual(["JPY"]);
      expect(noMatch.rates).toEqual([]);
      clock.mockReturnValue(300_999);
      expect((await market.exchangeRates(origin)).rates).toHaveLength(2);
      expect(fetcher).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(301_000);
      await market.exchangeRates(origin);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("sets a five-minute edge cache TTL and uses the cached feed from a new instance", async () => {
    let stored: Response | undefined;
    const cache: Cache = {
      delete: vi.fn(),
      match: vi.fn(async () => stored?.clone()),
      put: vi.fn(async (_, response: Response) => { stored = response; }),
    };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(fxXml));
    await new MarketData(fetcher, cache).exchangeRates(origin);
    expect(cache.put).toHaveBeenCalledWith(origin + "/__cache/vietcombank-rates", expect.any(Response));
    expect(stored?.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect((await new MarketData(fetcher, cache).exchangeRates(origin)).rates).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
