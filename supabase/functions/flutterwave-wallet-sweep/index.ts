import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { requireServiceRole } from "../_shared/auth.ts";
import {
  createSupabaseClient,
  handleCommonError,
  handleCorsOptions,
  jsonResponse,
} from "../_shared/utils.ts";
import { newPayoutReference, transferLimitNaira } from "../_shared/flutterwave.ts";

/**
 * A3-FLW wallet sweep (§15.17).
 *
 * release_escrow() only writes the ledger credit; this function is the separate
 * service-role step that moves a released order's money into the seller's
 * Flutterwave payout subaccount. It is deliberately NOT part of release_escrow:
 * a provider outage must never be able to corrupt a release.
 *
 * Safety rules:
 * - Disabled unless FLW_WALLET_SWEEP_ENABLED=true. A3 ships only after Transfers
 *   has paid a real seller once.
 * - Only credits whose order was released at least FLW_SWEEP_HOLD_DAYS ago are
 *   swept, so the dispute/refund window stays inside the platform balance.
 * - One payouts row per transfer, reference server-generated; a row that is
 *   still open counts against the balance on the next run, so a retry cannot
 *   double-sweep even if the webhook has not arrived yet.
 * - Amounts above the per-transfer cap are split into several transfers.
 *
 * Body: { sellerId?: string, dryRun?: boolean }
 */

serve(async (req) => {
  if (req.method === "OPTIONS") return handleCorsOptions();
  if (req.method !== "POST") return jsonResponse(405, { error: "Method Not Allowed" });

  if (!requireServiceRole(req)) {
    return jsonResponse(403, { error: "service_role_required" });
  }

  if (Deno.env.get("FLW_WALLET_SWEEP_ENABLED") !== "true") {
    return jsonResponse(409, {
      error: "wallet_sweep_disabled",
      hint: "Set FLW_WALLET_SWEEP_ENABLED=true after Transfers has paid one real seller.",
    });
  }

  const supabase = createSupabaseClient();
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabase || !supabaseUrl || !serviceKey) {
    return jsonResponse(500, { error: "server_misconfigured" });
  }

  const body = await req.json().catch(() => ({}));
  const sellerId: string | undefined = body?.sellerId;
  const dryRun: boolean = body?.dryRun === true;

  const holdDays = Number(Deno.env.get("FLW_SWEEP_HOLD_DAYS") ?? "7");
  const minKobo = Number(Deno.env.get("FLW_SWEEP_MIN_KOBO") ?? "10000");
  const limitKobo = transferLimitNaira() * 100;
  const cutoff = new Date(Date.now() - holdDays * 24 * 60 * 60 * 1000).toISOString();

  try {
    let query = supabase
      .from("profiles")
      .select("id, business_name, flw_wallet_barter_id, flw_wallet_nuban")
      .not("flw_wallet_barter_id", "is", null);

    if (sellerId) query = query.eq("id", sellerId);

    const { data: sellers, error: sellersError } = await query;
    if (sellersError) throw sellersError;

    const results: any[] = [];

    for (const seller of sellers ?? []) {
      const { data: credits } = await supabase
        .from("ledger_entries")
        .select("amount, order_id")
        .eq("seller_id", seller.id)
        .eq("type", "credit")
        .not("order_id", "is", null);

      const orderIds = [...new Set((credits ?? []).map((row) => row.order_id))];

      let released: Record<string, string | null> = {};
      if (orderIds.length > 0) {
        const { data: orders } = await supabase
          .from("orders")
          .select("id, release_date")
          .in("id", orderIds);

        released = Object.fromEntries(
          (orders ?? []).map((order) => [order.id, order.release_date]),
        );
      }

      const eligibleCredits = (credits ?? []).reduce((sum, row) => {
        const releaseDate = released[row.order_id];
        return releaseDate && releaseDate <= cutoff ? sum + row.amount : sum;
      }, 0);

      const { data: debits } = await supabase
        .from("ledger_entries")
        .select("amount")
        .eq("seller_id", seller.id)
        .eq("type", "debit");

      const debitTotal = (debits ?? []).reduce((sum, row) => sum + row.amount, 0);

      const { data: open } = await supabase
        .from("payouts")
        .select("amount")
        .eq("seller_id", seller.id)
        .in("status", ["pending", "processing"]);

      const openTotal = (open ?? []).reduce((sum, row) => sum + row.amount, 0);

      // Money already sitting in the seller's PSA must not be swept twice. Sweeps
      // are not ledger debits (they are custody moves), so this balance is the
      // only record that the funds have already left the platform wallet.
      const { data: psaBalance } = await supabase.rpc("seller_psa_balance", {
        p_seller_id: seller.id,
      });
      const inPsa = Math.max(Number(psaBalance ?? 0), 0);

      const owed = eligibleCredits - debitTotal - openTotal - inPsa;
      const available = Math.max(owed, 0);

      // v3 transfers take whole naira and nairaAmount() rounds up, so sweep only
      // the whole-naira part: rounding up would move more than the seller holds.
      // The kobo remainder stays on the ledger and is picked up by a later run.
      const sweepable = available - (((available % 100) + 100) % 100);

      if (sweepable < Math.max(minKobo, 100)) {
        results.push({ seller_id: seller.id, swept: false, available, sweepable });
        continue;
      }

      if (dryRun) {
        results.push({ seller_id: seller.id, swept: false, dry_run: true, available, sweepable });
        continue;
      }

      const chunks: number[] = [];
      let remaining = sweepable;
      while (remaining > 0) {
        const chunk = Math.min(remaining, limitKobo);
        chunks.push(chunk);
        remaining -= chunk;
      }

      for (const amount of chunks) {
        const reference = newPayoutReference();

        const { data: payout, error: insertError } = await supabase
          .from("payouts")
          .insert({
            seller_id: seller.id,
            amount,
            fee: 0,
            net_amount: amount,
            status: "pending",
            reference,
            account_number: seller.flw_wallet_nuban ?? seller.flw_wallet_barter_id,
            bank_name: "Flutterwave",
            account_name: seller.business_name,
            bank_code: "flutterwave",
            provider: "flutterwave",
            kind: "wallet_sweep",
          })
          .select("id, reference")
          .single();

        if (insertError || !payout) {
          results.push({ seller_id: seller.id, swept: false, error: "insert_failed" });
          continue;
        }

        const response = await fetch(`${supabaseUrl}/functions/v1/flutterwave-payout`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${serviceKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ payoutId: payout.id }),
        });

        const result = await response.json().catch(() => null);

        results.push({
          seller_id: seller.id,
          swept: response.ok && result?.status === "success",
          payout_id: payout.id,
          reference: payout.reference,
          amount,
          transfer_id: result?.data?.transfer_id ?? null,
          error: response.ok ? null : result?.error ?? "transfer_failed",
        });
      }
    }

    return jsonResponse(200, { status: "success", hold_days: holdDays, results });
  } catch (error) {
    return handleCommonError(error, "flutterwave-wallet-sweep");
  }
});
