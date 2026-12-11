import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { requireUser } from "../_shared/auth.ts";
import {
  handleCommonError,
  handleCorsOptions,
  jsonResponse,
} from "../_shared/utils.ts";
import {
  flutterwaveError,
  flutterwaveOk,
  flutterwaveRequest,
  nairaAmount,
} from "../_shared/flutterwave.ts";
import { isBillingCycle, planPriceKobo } from "../_shared/subscriptions.ts";

/**
 * Starts a Flutterwave v3 checkout for a subscription (plan §15.15).
 *
 * - JWT required; the buyer is always the caller.
 * - The amount comes from `pricing_plans` on the server, never from the body, so
 *   a client cannot buy a yearly plan for one naira.
 * - The charge carries `meta.kind = "subscription"`, which is how
 *   `flutterwave-webhook` recognises it and activates the plan server-side.
 * - Returns the hosted checkout link; the browser only redirects to it. No
 *   activation happens here — the webhook is the only writer.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function siteOrigin(req: Request): string | null {
  const configured = Deno.env.get("SITE_URL");
  const raw = configured || req.headers.get("Origin");
  if (!raw) return null;

  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") return handleCorsOptions();
  if (req.method !== "POST") return jsonResponse(405, { error: "Method Not Allowed" });

  const auth = await requireUser(req);
  if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(400, { error: "Invalid JSON body" });
  }

  const planId: string | undefined = body?.planId;
  const cycle = body?.billingCycle;

  if (!planId || !UUID_RE.test(planId)) {
    return jsonResponse(400, { error: "A valid planId is required" });
  }

  if (!isBillingCycle(cycle)) {
    return jsonResponse(400, { error: "billingCycle must be 'monthly' or 'yearly'" });
  }

  const email = auth.user.email;
  if (!email) return jsonResponse(400, { error: "missing_customer_email" });

  const origin = siteOrigin(req);
  if (!origin) return jsonResponse(500, { error: "site_url_not_configured" });

  try {
    const priceKobo = await planPriceKobo(auth.supabase, planId, cycle);
    // A free or missing plan is not something Flutterwave can charge for.
    if (priceKobo === null) {
      return jsonResponse(422, { error: "plan_not_payable" });
    }

    const txRef = `TSSUB-${auth.user.id.slice(0, 8)}-${Date.now()}`;

    const payload = {
      tx_ref: txRef,
      amount: nairaAmount(priceKobo),
      currency: "NGN",
      redirect_url: `${origin}/dashboard?subscription=success`,
      customer: { email },
      customizations: {
        title: "Tonstores subscription",
        description: `${cycle === "yearly" ? "Yearly" : "Monthly"} plan`,
      },
      meta: {
        kind: "subscription",
        user_id: auth.user.id,
        plan_id: planId,
        billing_cycle: cycle,
      },
    };

    const { httpStatus, body: result } = await flutterwaveRequest("/v3/payments", {
      method: "POST",
      body: payload,
    });

    if (!flutterwaveOk(result) || !result?.data?.link) {
      console.error("Flutterwave subscription checkout failed:", httpStatus, result);
      return jsonResponse(httpStatus >= 400 ? httpStatus : 502, {
        error: flutterwaveError(result, "checkout_initialization_failed"),
      });
    }

    return jsonResponse(200, {
      status: "success",
      message: "Checkout initialized",
      data: {
        link: result.data.link,
        tx_ref: txRef,
        reference: txRef,
        plan_id: planId,
        billing_cycle: cycle,
        amount: payload.amount,
        currency: "NGN",
      },
    });
  } catch (error) {
    return handleCommonError(error, "flutterwave-subscription-checkout");
  }
});
