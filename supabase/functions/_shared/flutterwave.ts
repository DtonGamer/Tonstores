/**
 * Flutterwave v3 client shared by every `flutterwave-*` function (plan §15).
 *
 * Two rules that every caller must respect:
 *  - v3 speaks MAJOR units (naira). The database stores kobo. Every outgoing
 *    amount goes through nairaAmount(); every incoming amount through
 *    koboFromNaira().
 *  - A v3 response is successful only when body.status === "success"; the HTTP
 *    status alone is not enough (v3 can return HTTP 200 with status: "error").
 */

const API_ORIGIN = "https://api.flutterwave.com";
const REQUEST_TIMEOUT_MS = 20_000;

export type FlwResponse = {
  httpStatus: number;
  body: any;
};

export function flutterwaveKey(): string | null {
  return Deno.env.get("FLW_SECRET_KEY") ?? null;
}

export function flutterwaveOk(body: any): boolean {
  return body?.status === "success";
}

/** Kobo (DB) -> whole naira (v3). Rounds up so an order is never undercharged. */
export function nairaAmount(kobo: number): number {
  return Math.ceil(Number(kobo) / 100);
}

/** Naira (v3 response) -> kobo (DB). */
export function koboFromNaira(naira: number | string): number {
  return Math.round(Number(naira) * 100);
}

/**
 * Flutterwave's NG bank-transfer fee in kobo, tiered by naira amount. Used only
 * to size a PSA-funded withdrawal, because Flutterwave takes that fee from the
 * PSA itself; the webhook then replaces the estimate with the real fee.
 */
export function transferFeeKobo(amountKobo: number): number {
  const naira = Math.ceil(Number(amountKobo) / 100);
  if (naira <= 5_000) return 1_000;
  if (naira <= 50_000) return 2_500;
  return 5_000;
}

/**
 * Per-transfer cap, in naira. The account's current limit is NGN 500,000; keep it
 * in a secret so the limit can move without a deploy.
 */
export function transferLimitNaira(): number {
  const raw = Number(Deno.env.get("FLW_TRANSFER_LIMIT_NGN") ?? "500000");
  return Number.isFinite(raw) && raw > 0 ? raw : 500_000;
}

/**
 * A v3 transfer reference: 6-42 characters, A-Za-z0-9- only.
 * "TS-" + 32 hex characters = 35.
 */
export function newPayoutReference(): string {
  return `TS-${crypto.randomUUID().replace(/-/g, "")}`;
}

/**
 * Test-mode references may carry Flutterwave's mock suffixes (`_PMCK`,
 * `_PMCK_ST_F`, `DU_{minutes}`). They must never reach a live transfer, so they
 * are opt-in through a secret, not baked into the code path.
 */
export function testReference(reference: string): string {
  const suffix = Deno.env.get("FLW_TEST_REFERENCE_SUFFIX");
  return suffix ? `${reference}${suffix}` : reference;
}

/**
 * Transfers are IP-gated by Flutterwave even in test mode. Until a fixed-IP
 * relay is configured (or the test-mode 0.0.0.0 whitelist bypass is used),
 * flutterwave-payout must refuse rather than call Flutterwave directly from an
 * unwhitelisted Supabase egress IP.
 */
export function relayConfigured(): boolean {
  return Boolean(Deno.env.get("FLW_RELAY_URL") && Deno.env.get("FLW_RELAY_SECRET"));
}

/**
 * Sandbox-only escape hatch for the IP whitelist.
 *
 * Flutterwave test mode accepts `0.0.0.0` in the whitelist, which permits any
 * source address, so a direct call from Supabase can prove a transfer before the
 * relay exists. It must never be enabled in live mode: Supabase has no fixed
 * egress IP, so a live whitelist cannot name it.
 */
export function directTransfersAllowed(): boolean {
  return Deno.env.get("FLW_ALLOW_DIRECT_TRANSFERS") === "true";
}

/**
 * Which origin can legally call POST /v3/transfers: the fixed-IP relay when it
 * is configured, otherwise a direct call only when the sandbox flag is on.
 * Returns null when neither is available, so callers can refuse cleanly.
 */
export function transferRoute(): "relay" | "direct" | null {
  if (relayConfigured()) return "relay";
  if (directTransfersAllowed()) return "direct";
  return null;
}

function relayOrigin(): string {
  const url = Deno.env.get("FLW_RELAY_URL");
  if (!url) throw new Error("flutterwave_relay_not_configured");
  return url.replace(/\/+$/, "");
}

/**
 * Calls Flutterwave v3. Pass a path that starts with /v3 (e.g. "/v3/payments").
 * Transfers must go through the fixed-IP relay: viaRelay: true.
 */
export async function flutterwaveRequest(
  path: string,
  init: { method?: string; body?: unknown; viaRelay?: boolean } = {},
): Promise<FlwResponse> {
  const key = flutterwaveKey();
  if (!key) throw new Error("flutterwave_not_configured");

  const method = init.method ?? "GET";
  const origin = init.viaRelay ? relayOrigin() : API_ORIGIN;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };

  if (init.viaRelay) {
    const secret = Deno.env.get("FLW_RELAY_SECRET");
    if (!secret) throw new Error("flutterwave_relay_not_configured");
    headers["X-Relay-Secret"] = secret;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
    });

    const body = await response.json().catch(() => null);
    return { httpStatus: response.status, body };
  } finally {
    clearTimeout(timeout);
  }
}

/** Constant-time string compare for the webhook's `verif-hash` header. */
export function secretMatches(provided: string | null, expected: string | null): boolean {
  if (!provided || !expected) return false;

  const a = new TextEncoder().encode(provided);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;

  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** Extracts a human-readable message from a v3 error body. */
export function flutterwaveError(body: any, fallback = "Flutterwave API error"): string {
  return body?.message || body?.error || fallback;
}
