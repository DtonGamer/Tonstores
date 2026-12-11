/**
 * Subscription activation from a verified Flutterwave charge.
 *
 * Subscriptions used to be activated in the browser: the Flutterwave checkout
 * fired onSuccess and the client wrote status "active" into `subscriptions`.
 * Any user could therefore grant themselves a paid plan by calling the same
 * insert/update from the console. Activation now happens only here, after the
 * webhook has re-verified the charge with /v3/transactions/{id}/verify and the
 * amount has been matched against `pricing_plans`.
 */

import { koboFromNaira } from "./flutterwave.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BillingCycle = "monthly" | "yearly";

export function isBillingCycle(value: unknown): value is BillingCycle {
  return value === "monthly" || value === "yearly";
}

export function periodEnd(start: Date, cycle: BillingCycle): Date {
  const end = new Date(start.getTime());
  end.setDate(end.getDate() + (cycle === "yearly" ? 365 : 30));
  return end;
}

/**
 * Price in kobo for a plan and cycle, read from the database (never the client).
 */
export async function planPriceKobo(
  supabase: any,
  planId: string,
  cycle: BillingCycle,
): Promise<number | null> {
  const column = cycle === "yearly" ? "yearly_price" : "monthly_price";
  const { data, error } = await supabase
    .from("pricing_plans")
    .select(`id, ${column}`)
    .eq("id", planId)
    .maybeSingle();

  if (error || !data) return null;

  const value = Number(data[column]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Applies a verified subscription charge to `subscriptions`.
 *
 * `subscriptions.user_id` is unique, so one row per user is upserted rather than
 * inserted: a renewal replaces the period instead of creating a second row.
 * Throws on any mismatch — the caller records the error on `webhook_events` and
 * nothing is activated.
 */
export async function activateSubscriptionFromCharge(
  supabase: any,
  transaction: any,
): Promise<{ user_id: string; plan_id: string; cycle: BillingCycle; period_end: string }> {
  const meta = transaction?.meta ?? {};
  const userId = String(meta.user_id ?? "");
  const planId = String(meta.plan_id ?? "");
  const cycle = meta.billing_cycle;

  if (!UUID_RE.test(userId)) throw new Error("subscription_missing_user");
  if (!UUID_RE.test(planId)) throw new Error("subscription_missing_plan");
  if (!isBillingCycle(cycle)) throw new Error("subscription_missing_billing_cycle");

  const currency = String(transaction?.currency ?? "").toUpperCase();
  if (currency !== "NGN") throw new Error(`subscription_currency_mismatch:${currency}`);

  const priceKobo = await planPriceKobo(supabase, planId, cycle);
  if (priceKobo === null) throw new Error("subscription_plan_not_found");

  // v3 reports major units; the database stores kobo.
  const paidKobo = koboFromNaira(transaction?.amount ?? 0);
  if (paidKobo < priceKobo) {
    throw new Error(`subscription_underpaid paid=${paidKobo} expected=${priceKobo}`);
  }

  const start = new Date();
  const end = periodEnd(start, cycle);

  const { error } = await supabase.from("subscriptions").upsert(
    {
      user_id: userId,
      plan_id: planId,
      status: "active",
      payment_provider: "flutterwave",
      payment_provider_subscription_id: String(transaction?.id ?? transaction?.tx_ref ?? ""),
      current_period_start: start.toISOString(),
      current_period_end: end.toISOString(),
      cancel_at_period_end: false,
      updated_at: start.toISOString(),
    },
    { onConflict: "user_id" },
  );

  if (error) throw error;

  return { user_id: userId, plan_id: planId, cycle, period_end: end.toISOString() };
}
