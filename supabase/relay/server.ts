/**
 * Fixed-IP relay for Flutterwave Transfers (plan §15.17).
 *
 * Supabase Edge Functions have no static egress IP, and Flutterwave only accepts
 * transfer calls from a whitelisted IP. This forwarder runs on a small VPS whose
 * public IP is whitelisted, and allows exactly two routes:
 *
 *   POST /v3/transfers
 *   GET  /v3/transfers/{id}
 *
 * It does no business logic: it forwards the caller's Authorization header and
 * its own shared secret check, keeps nothing on disk, and never logs a body.
 *
 * Env: PORT (default 8787), RELAY_SECRET (required).
 */

const PORT = Number(Deno.env.get("PORT") ?? "8787");
const RELAY_SECRET = Deno.env.get("RELAY_SECRET") ?? "";
const UPSTREAM = "https://api.flutterwave.com";
const MAX_BODY_BYTES = 16 * 1024;

function constantTimeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

function routeAllowed(method: string, pathname: string): boolean {
  if (pathname === "/v3/transfers" && method === "POST") return true;
  return method === "GET" && /^\/v3\/transfers\/[A-Za-z0-9_-]+$/.test(pathname);
}

Deno.serve({ port: PORT }, async (req) => {
  const url = new URL(req.url);

  if (url.pathname === "/health" && req.method === "GET") {
    return new Response("ok");
  }

  if (!routeAllowed(req.method, url.pathname)) {
    return new Response(JSON.stringify({ error: "not_found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!RELAY_SECRET) {
    console.error("RELAY_SECRET is not set");
    return new Response(JSON.stringify({ error: "relay_misconfigured" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }

  const providedSecret = req.headers.get("X-Relay-Secret") ?? "";
  if (!constantTimeEqual(providedSecret, RELAY_SECRET)) {
    return new Response(JSON.stringify({ error: "forbidden" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }

  const authorization = req.headers.get("Authorization");
  if (!authorization) {
    return new Response(JSON.stringify({ error: "missing_authorization" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  let body: string | undefined;
  if (req.method === "POST") {
    const text = await req.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
      return new Response(JSON.stringify({ error: "body_too_large" }), {
        status: 413,
        headers: { "Content-Type": "application/json" },
      });
    }
    body = text;
  }

  try {
    const upstream = await fetch(`${UPSTREAM}${url.pathname}${url.search}`, {
      method: req.method,
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body,
      signal: AbortSignal.timeout(20_000),
    });

    // Stream the provider response back unchanged; no body logging.
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("Content-Type") ?? "application/json",
      },
    });
  } catch (error) {
    console.error("Upstream request failed:", (error as Error).message);
    return new Response(JSON.stringify({ error: "upstream_unavailable" }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }
});
