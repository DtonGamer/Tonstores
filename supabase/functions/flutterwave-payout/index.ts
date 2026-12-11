import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { requireServiceRole } from "../_shared/auth.ts";
import {
  createSupabaseClient,
  handleCommonError,
  handleCorsOptions,
  jsonResponse,
} from "../_shared/utils.ts";
import {
  flutterwaveError,
  flutterwaveOk,
  flutterwaveRequest,
  koboFromNaira,
  nairaAmount,
  testReference,
  transferLimitNaira,
  transferRoute,
} from "../_shared/flutterwave.ts";

/**
 * The only Flutterwave Transfer caller (§15.8, §15.11).
 *
 * - Service role only: a client must never choose the amount or the reference.
 * - Reads the pending payouts row, so the amount is whatever
 *   request_payout_atomic() reserved.
 * - Calls POST /v3/transfers through the fixed-IP relay (Flutterwave's IP
 *   whitelist has no Supabase egress address).
 * - `requires_approval` is not success: the payout stays pending for an admin.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_NARRATION = 180;

serve(async (req) => {
  if (req.method === "OPTIONS") return handleCorsOptions();
  if (req.method !== "POST") return jsonResponse(405, { error: "Method Not Allowed" });

  if (!requireServiceRole(req)) {
    return jsonResponse(403, { error: "service_role_required" });
  }

  // Flutterwave rejects transfers from an unwhitelisted IP even in test mode.
  // Production always goes through the fixed-IP relay; the only alternative is
  // an explicit sandbox flag for a 0.0.0.0 whitelist bypass, which must never be
  // on in live mode (Supabase has no fixed egress address to whitelist).
  const route = transferRoute();
  if (!route) {
    return jsonResponse(503, {
      error: "relay_not_configured",
      hint:
        "Set FLW_RELAY_URL and FLW_RELAY_SECRET after deploying supabase/relay and whitelisting its IP. For a sandbox-only proof, whitelist 0.0.0.0 in test mode and set FLW_ALLOW_DIRECT_TRANSFERS=true. The payout row stays pending and can be retried.",
    });
  }

  if (route === "direct") {
    console.warn(
      "flutterwave-payout: calling /v3/transfers directly (sandbox whitelist bypass). Never run this in live mode.",
    );
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(400, { error: "Invalid JSON body" });
  }

  const payoutId: string | undefined = body?.payoutId;
  if (!payoutId || !UUID_RE.test(payoutId)) {
    return jsonResponse(400, { error: "A valid payoutId is required" });
  }

  const supabase = createSupabaseClient();
  if (!supabase) return jsonResponse(500, { error: "server_misconfigured" });

  try {
    const { data: payout, error } = await supabase
      .from("payouts")
      .select(
        "id, seller_id, amount, fee, net_amount, status, reference, transfer_id, account_number, bank_code, bank_name, account_name, provider, kind, debit_subaccount",
      )
      .eq("id", payoutId)
      .maybeSingle();

    if (error || !payout) return jsonResponse(404, { error: "payout_not_found" });

    if (payout.status !== "pending" && payout.status !== "processing") {
      return jsonResponse(409, { error: "payout_not_pending", status: payout.status });
    }

    if (payout.transfer_id) {
      return jsonResponse(409, {
        error: "transfer_already_started",
        transfer_id: payout.transfer_id,
      });
    }

    // A PSA-funded transfer is debited from the seller's subaccount, and
    // Flutterwave takes its fee from that same subaccount. So we send net_amount
    // (gross minus the reserved fee) and the PSA total debit stays == amount.
    const amountKobo = payout.debit_subaccount
      ? Number(payout.net_amount ?? payout.amount)
      : Number(payout.amount);

    if (!Number.isFinite(amountKobo) || amountKobo <= 0) {
      return jsonResponse(422, { error: "payout_amount_invalid" });
    }

    const naira = nairaAmount(amountKobo);
    const limit = transferLimitNaira();
    if (naira > limit) {
      return jsonResponse(422, {
        error: "amount_exceeds_transfer_limit",
        amount: naira,
        limit,
      });
    }

    let accountBank = payout.bank_code;
    let accountNumber = payout.account_number;

    // Wallet-to-wallet sweep: the destination is the seller's PSA barter id.
    if (payout.kind === "wallet_sweep") {
      const { data: profile } = await supabase
        .from("profiles")
        .select("flw_wallet_barter_id")
        .eq("id", payout.seller_id)
        .maybeSingle();

      if (!profile?.flw_wallet_barter_id) {
        return jsonResponse(409, { error: "wallet_not_provisioned" });
      }

      accountBank = "flutterwave";
      accountNumber = profile.flw_wallet_barter_id;
    }

    if (!accountBank || !accountNumber) {
      return jsonResponse(422, { error: "missing_destination_account" });
    }

    const reference = testReference(payout.reference);
    const siteUrl = Deno.env.get("SITE_URL");

    const payload: Record<string, unknown> = {
      account_bank: accountBank,
      account_number: accountNumber,
      amount: naira,
      narration: `Tonstores payout ${payout.reference}`.slice(0, MAX_NARRATION),
      currency: "NGN",
      reference,
      ...(siteUrl ? { callback_url: `${siteUrl.replace(/\/+$/, "")}/` } : {}),
      ...(payout.debit_subaccount ? { debit_subaccount: payout.debit_subaccount } : {}),
    };

    const { httpStatus, body: result } = await flutterwaveRequest("/v3/transfers", {
      method: "POST",
      body: payload,
      viaRelay: route === "relay",
    });

    if (!flutterwaveOk(result) || !result?.data) {
      console.error("Flutterwave transfer rejected:", httpStatus, result);
      await supabase
        .from("payouts")
        .update({ status: "failed", updated_at: new Date().toISOString() })
        .eq("id", payout.id)
        .in("status", ["pending", "processing"]);

      return jsonResponse(httpStatus >= 400 ? httpStatus : 502, {
        error: flutterwaveError(result, "transfer_rejected"),
      });
    }

    const transfer = result.data;
    const requiresApproval =
      Number(transfer?.requires_approval ?? result?.requires_approval ?? 0) === 1;

    const fee = transfer?.fee == null ? 0 : koboFromNaira(transfer.fee);

    const newStatus = requiresApproval ? "pending" : "processing";

    const { error: updateError } = await supabase
      .from("payouts")
      .update({
        status: newStatus,
        transfer_id: transfer.id == null ? null : String(transfer.id),
        fee,
        updated_at: new Date().toISOString(),
      })
      .eq("id", payout.id);

    if (updateError) console.error("Failed to store transfer id:", updateError);

    if (!requiresApproval && payout.kind !== "wallet_sweep") {
      const next = new Date();
      next.setDate(next.getDate() + 1);
      next.setHours(0, 0, 0, 0);

      await supabase
        .from("profiles")
        .update({
          last_payout_at: new Date().toISOString(),
          next_payout_available_at: next.toISOString(),
        })
        .eq("id", payout.seller_id);
    }

    return jsonResponse(200, {
      status: "success",
      message: requiresApproval ? "Transfer needs approval" : "Transfer initiated",
      data: {
        payout_id: payout.id,
        reference: payout.reference,
        transfer_id: transfer.id,
        transfer_status: transfer.status,
        requires_approval: requiresApproval,
        payout_status: newStatus,
        amount: naira,
        fee,
      },
    });
  } catch (error) {
    return handleCommonError(error, "flutterwave-payout");
  }
});
