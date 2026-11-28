import { asObject } from "./market";

export interface Env {
  PAY_TO: string;
  PRICE_ATOMIC: string;
  FACILITATOR_URL: string;
  FREE_MODE: string;
}

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

export function paymentRequirements(env: Env, resource: string, description: string) {
  if (!/^0x[\da-f]{40}$/i.test(env.PAY_TO) || /^0x0{40}$/i.test(env.PAY_TO) ||
      !/^[1-9]\d*$/.test(env.PRICE_ATOMIC)) return undefined;
  return {
    scheme: "exact",
    network: "base",
    maxAmountRequired: env.PRICE_ATOMIC,
    resource,
    description,
    mimeType: "application/json",
    payTo: env.PAY_TO,
    maxTimeoutSeconds: 60,
    asset: USDC,
    extra: { name: "USD Coin", version: "2" },
  };
}

type PaymentRequirements = NonNullable<ReturnType<typeof paymentRequirements>>;

export function paymentRequired(requirements: PaymentRequirements, error: string): Response {
  return Response.json({ x402Version: 1, error, accepts: [requirements] }, {
    status: 402,
    headers: { "Cache-Control": "no-store" },
  });
}

export function paymentPayload(header: string | null) {
  if (!header || header.length > 8_192) return undefined;
  try {
    const decoded = asObject(JSON.parse(atob(header)));
    if (decoded?.x402Version === 1 && decoded.scheme === "exact" &&
      decoded.network === "base" && asObject(decoded.payload)) {
      return decoded;
    }
  } catch {
    return undefined;
  }
}

export class Facilitator {
  private readonly url: string;

  constructor(
    facilitatorUrl: string,
    private readonly paymentPayload: Record<string, unknown>,
    private readonly paymentRequirements: PaymentRequirements,
    private readonly fetcher: typeof fetch,
  ) {
    const url = new URL(facilitatorUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      throw new Error("Invalid facilitator URL");
    }
    this.url = url.href.replace(/\/$/, "");
  }

  private async submit(action: "verify" | "settle", outcomeKey: "isValid" | "success") {
    const fetcher = this.fetcher;
    const response = await fetcher(`${this.url}/${action}`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        x402Version: 1,
        paymentPayload: this.paymentPayload,
        paymentRequirements: this.paymentRequirements,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok && response.status !== 400 && response.status !== 402) {
      throw new Error("Facilitator unavailable");
    }
    const result = asObject(await response.json());
    if (!result || typeof result[outcomeKey] !== "boolean" || (!response.ok && result[outcomeKey])) {
      throw new Error("Invalid facilitator response");
    }
    return result;
  }

  async verify() {
    return (await this.submit("verify", "isValid")).isValid === true;
  }

  async settle() {
    const result = await this.submit("settle", "success");
    if (result.success === false) return undefined;
    if (result.network !== "base" || typeof result.transaction !== "string" || !result.transaction) {
      throw new Error("Invalid settlement receipt");
    }
    return btoa(JSON.stringify(result));
  }
}
