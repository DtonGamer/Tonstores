import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import {
  createSupabaseClient,
  handleCorsOptions,
  jsonResponse,
} from "../_shared/utils.ts";
import { chargeMatchesOrder, markOrderPaid } from "../_shared/orders.ts";
import { activateSubscriptionFromCharge } from "../_shared/subscriptions.ts";
import {
  flutterwaveOk,
  flutterwaveRequest,
  koboFromNaira,
  secretMatches,
} from "../_shared/flutterwave.ts";

/**
 * Flutterwave v3 webhook (plan §15.10).
 *
 * - Auth is the plain `verif-hash` header compared to FLW_SECRET_HASH. v3 does
 *   not sign the body, so the body alone is never trusted: a charge is
 *   re-verified through /v3/transactions/{id}/verify before it can mark an order
 *   paid.
 * - Every delivery is stored in webhook_events keyed by
 *   (event, data.id, data.status). A repeat delivery is acknowledged and dropped,
 *   which makes the 3x/30min retries safe.
 * - The request is acknowledged immediately; the writes run afterwards, inside
 *   the 60-second window.
 */

async function processEvent(supabase: any, event: string, data: any): Promise<void> {
  // Route on the payload, not the event name. Flutterwave's event.type values
  // are not stable: a card charge for an order arrives labelled
  // BANK_TRANSFER_TRANSACTION on this account. Anything carrying a tx_ref is a
  // charge, and the charge path re-verifies reference, currency, status and
  // amount with Flutterwave before it can touch an order.
  const chargeRef = data?.tx_ref ?? data?.txRef;
  const isCharge = event === "charge.completed" || Boolean(chargeRef);
  const isTransfer = !isCharge && (event === "transfer.completed" || Boolean(data?.reference));

  if (isCharge) {
    // A failed charge is not an order state change: the buyer can retry the same
    // order through flutterwave-create-checkout, and the expiry job fails stale
    // pending orders. Record only.
    const chargeStatus = String(data?.status ?? "").toLowerCase();
    if (chargeStatus !== "successful" && chargeStatus !== "succeeded") return;

    const transactionId = data?.id;
    const reference = data?.tx_ref ?? data?.txRef;

    let transaction: any = null;

    if (transactionId) {
      const { body: result } = await flutterwaveRequest(
        `/v3/transactions/${encodeURIComponent(String(transactionId))}/verify`,
      );
      if (flutterwaveOk(result)) {
        transaction = Array.isArray(result.data) ? result.data[0] : result.data;
      }
    }

    // A v4 charge id is not a v3 transaction id, so fall back to the reference
    // (tx_ref in v3, txRef in v4) before giving up on the verification.
    if (!transaction && reference) {
      const { body: result } = await flutterwaveRequest(
        `/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(String(reference))}`,
      );
      if (flutterwaveOk(result)) {
        transaction = Array.isArray(result.data) ? result.data[0] : result.data;
      } else {
        throw new Error(`verify_failed: ${result?.message ?? "unknown"}`);
      }
    }

    if (!transaction) throw new Error("verify_returned_no_transaction");

    // Subscription charges carry meta.kind instead of an order. They are
    // activated here and nowhere else: the browser no longer writes
    // `subscriptions`, so this verified path is the only way to a paid plan.
    if (String(transaction.meta?.kind ?? "") === "subscription") {
      const result = await activateSubscriptionFromCharge(supabase, transaction);
      console.log(
        `flutterwave-webhook.subscription_activated user=${result.user_id} plan=${result.plan_id} cycle=${result.cycle} ends=${result.period_end}`,
      );
      return;
    }

    let order: any = null;

    if (transaction.tx_ref) {
      const { data: byReference } = await supabase
        .from("orders")
        .select("id, status, payment_status, payment_reference, total_amount, catalog_id, user_id")
        .eq("payment_reference", transaction.tx_ref)
        .maybeSingle();
      order = byReference;
    }

    // A superseded checkout link: the order id is in the transaction meta.
    if (!order && transaction.meta?.order_id) {
      const { data: byMeta } = await supabase
        .from("orders")
        .select("id, status, payment_status, payment_reference, total_amount, catalog_id, user_id")
        .eq("id", String(transaction.meta.order_id))
        .maybeSingle();
      order = byMeta;
    }

    if (!order) throw new Error("order_not_found");

    const mismatch = chargeMatchesOrder(transaction, order);
    if (mismatch) throw new Error(mismatch);

    const { updated } = await markOrderPaid(supabase, order, {
      id: transaction.id,
      tx_ref: transaction.tx_ref,
    });
    console.log(`flutterwave-webhook.charge_settled order=${order.id} updated=${updated}`);
    return;
  }

  if (isTransfer) {
    // PSA wallet funding arrives as a transfer with debit_currency PSA and is
    // ignored here: it is money moving between platform-controlled wallets.
    if (String(data?.debit_currency ?? "").toUpperCase() === "PSA") return;

    const reference = data?.reference;
    if (!reference) return;

    const { data: payout } = await supabase
      .from("payouts")
      .select("id, seller_id, amount, status, reference, kind")
      .eq("reference", reference)
      .maybeSingle();

    if (!payout) return; // not one of ours

    const providerStatus = String(data?.status ?? "").toUpperCase();

    if (providerStatus === "SUCCESSFUL") {
      const fee = koboFromNaira(data?.fee ?? 0);
      const net = Math.max(payout.amount - fee, 0);

      await supabase
        .from("payouts")
        .update({
          status: "completed",
          fee,
          net_amount: net,
          transfer_id: data?.id == null ? undefined : String(data.id),
          updated_at: new Date().toISOString(),
        })
        .eq("id", payout.id)
        .in("status", ["pending", "processing"]);

      // A sweep is a custody move: the money leaves the platform wallet for the
      // seller's own PSA but the seller is still owed it, so it is NOT a ledger
      // debit. The debit happens when the seller withdraws it (a PSA-funded
      // payout carries debit_subaccount), which keeps seller_available_balance()
      // and seller_psa_balance() in step.
      if (payout.kind === "wallet_sweep") return;

      // Debit the seller ledger exactly once, on success only.
      const { data: existing } = await supabase
        .from("ledger_entries")
        .select("id")
        .eq("payout_id", payout.id)
        .eq("type", "debit")
        .maybeSingle();

      if (!existing) {
        const { error } = await supabase.from("ledger_entries").insert({
          seller_id: payout.seller_id,
          type: "debit",
          amount: payout.amount,
          reference: payout.reference,
          description: `Payout ${payout.reference}`,
          payout_id: payout.id,
          provider: "flutterwave",
        });
        if (error) throw error;
      }
      return;
    }

    if (providerStatus === "FAILED") {
      await supabase
        .from("payouts")
        .update({ status: "failed", updated_at: new Date().toISOString() })
        .eq("id", payout.id)
        .in("status", ["pending", "processing"]);
    }
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") return handleCorsOptions();
  if (req.method !== "POST") return jsonResponse(405, { error: "Method Not Allowed" });

  const rawBody = await req.text();

  // Proves the delivery reached this handler and records its shape. Kept because
  // a 400 that never shows up here means the platform rejected the request before
  // our code ran, which is otherwise indistinguishable from a bad payload.
  console.log(
    `flutterwave-webhook.received chars=${rawBody.length} content_type=${
      req.headers.get("content-type") ?? "none"
    } verif_hash=${req.headers.get("verif-hash") ? "present" : "missing"}`,
  );

  const secretHash = Deno.env.get("FLW_SECRET_HASH");
  if (!secretHash) {
    console.error("FLW_SECRET_HASH is not configured");
    return jsonResponse(500, { error: "webhook_not_configured" });
  }

  if (!secretMatches(req.headers.get("verif-hash"), secretHash)) {
    return jsonResponse(401, { error: "invalid_verif_hash" });
  }

  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    console.error(
      `flutterwave-webhook.bad_json bytes=${rawBody.length} preview=${
        JSON.stringify(rawBody.slice(0, 300))
      }`,
    );
    return jsonResponse(400, { error: "Invalid JSON body" });
  }

  // Flutterwave delivers several shapes, and this account sends the last one:
  //   v3  { "event": "charge.completed", "data": { ...transaction } }
  //   v4  { "event": { "type": "charge.completed" }, id, txRef, status, ... }
  //   v4d { "event.type": "charge.completed", id, txRef, status, ... }
  // The dotted form is a single literal key, not a nested object. In the flat
  // shapes the transaction *is* the top level, so the event body is the payload.
  const rawEvent = payload?.event;
  const dottedType = payload?.["event.type"] ?? payload?.["event_type"];
  let event: string | undefined =
    typeof rawEvent === "string"
      ? rawEvent
      : rawEvent?.type ?? dottedType ?? payload?.type;

  // Last resort: a flat transaction carries no event name at all. The charge
  // path still re-verifies with Flutterwave and matches the order and amount,
  // so deriving the event here decides routing only, never whether money is real.
  if (!event && (payload?.txRef || payload?.tx_ref)) event = "charge.completed";
  if (!event && payload?.reference) event = "transfer.completed";

  const data = payload?.data ?? (typeof rawEvent === "string" ? undefined : payload);

  if (!event || !data) {
    console.error(
      `flutterwave-webhook.missing_fields keys=${Object.keys(payload ?? {}).join(",")} event=${
        JSON.stringify(rawEvent ?? null)
      } dotted=${JSON.stringify(dottedType ?? null)} has_data=${Boolean(data)}`,
    );
    return jsonResponse(400, { error: "missing_event_or_data" });
  }

  console.log(
    `flutterwave-webhook.normalized event=${event} status=${String(
      data?.status ?? "none"
    )} ref=${String(data?.txRef ?? data?.tx_ref ?? data?.reference ?? "none")} id=${String(
      data?.id ?? "none"
    )}`,
  );

  const supabase = createSupabaseClient();
  if (!supabase) return jsonResponse(500, { error: "server_misconfigured" });

  const externalId = String(data.id ?? data.tx_ref ?? data.reference ?? "");
  const status = String(data.status ?? "");

  // Insert-first idempotency. A duplicate key means Flutterwave redelivered.
  const { data: inserted, error: insertError } = await supabase
    .from("webhook_events")
    .insert({
      provider: "flutterwave",
      event,
      external_id: externalId,
      status,
      payload,
    })
    .select("id");

  if (insertError) {
    if (insertError.code === "23505") {
      return jsonResponse(200, { status: "success", message: "duplicate_ignored" });
    }
    console.error("Failed to record webhook event:", insertError);
    return jsonResponse(500, { error: "failed_to_record_event" });
  }

  const eventRowId = inserted?.[0]?.id;

  const work = (async () => {
    try {
      await processEvent(supabase, event, data);
      if (eventRowId) {
        await supabase
          .from("webhook_events")
          .update({ processed_at: new Date().toISOString() })
          .eq("id", eventRowId);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Webhook processing failed:", event, message);
      if (eventRowId) {
        await supabase
          .from("webhook_events")
          .update({ error: message })
          .eq("id", eventRowId);
      }
    }
  })();

  const runtime = (globalThis as any).EdgeRuntime;
  if (runtime?.waitUntil) {
    runtime.waitUntil(work);
    return jsonResponse(200, { status: "success" });
  }

  await work;
  return jsonResponse(200, { status: "success" });
});
