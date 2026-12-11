import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { requireUser } from "../_shared/auth.ts";
import {
  handleCommonError,
  handleCorsOptions,
  jsonResponse,
} from "../_shared/utils.ts";
import {
  transferFeeKobo,
  transferLimitNaira,
  transferRoute,
} from "../_shared/flutterwave.ts";

/**
 * Seller-initiated payout (§15.11).
 *
 * 1. Derive the seller from the JWT — never from the body.
 * 2. request_payout_atomic() reserves the balance and inserts the payouts row.
 * 3. flutterwave-payout executes the transfer through the relay.
 *
 * The response never claims money moved: the transfer is final only when
 * `transfer.completed` arrives.
 */

const ERROR_STATUS: Record<string, number> = {
  payout_already_requested_today: 429,
  payout_no_balance: 400,
  payout_below_minimum: 400,
  payout_above_transfer_limit: 422,
  payout_no_bank_account: 409,
  payout_seller_not_found: 404,
};

serve(async (req) => {
  if (req.method === "OPTIONS") return handleCorsOptions();
  if (req.method !== "POST") return jsonResponse(405, { error: "Method Not Allowed" });

  const auth = await requireUser(req);
  if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) {
    return jsonResponse(500, { error: "server_misconfigured" });
  }

  // Fail closed before reserving anything. request_payout_atomic() creates the
  // payouts row and holds the seller's balance, so without a route to Flutterwave
  // (no relay host, or direct transfers disabled) the reserve would strand funds
  // in a payout that can never execute.
  if (!transferRoute()) {
    return jsonResponse(503, {
      error: "payouts_unavailable",
      hint:
        "Payouts are disabled until FLW_RELAY_URL and FLW_RELAY_SECRET are configured and the relay's IP is whitelisted. No balance was reserved.",
    });
  }

  const minAmountKobo = Number(Deno.env.get("FLW_MIN_PAYOUT_KOBO") ?? "10000");
  const maxAmountKobo = transferLimitNaira() * 100;

  try {
    // The fee only matters when the PSA funds the payout (Flutterwave takes it
    // from the PSA), but request_payout_atomic needs it up front to decide.
    const { data: balance } = await auth.supabase.rpc("seller_available_balance", {
      p_seller_id: auth.user.id,
    });
    const feeKobo = transferFeeKobo(Number(balance ?? 0));

    const { data: payout, error } = await auth.supabase.rpc("request_payout_atomic", {
      p_seller_id: auth.user.id,
      p_min_amount: Number.isFinite(minAmountKobo) ? minAmountKobo : 10000,
      p_max_amount: maxAmountKobo,
      p_fee_kobo: feeKobo,
    });

    if (error || !payout) {
      const reason = String(error?.message ?? "payout_request_failed");
      const known = Object.keys(ERROR_STATUS).find((key) => reason.includes(key));
      console.error("request_payout_atomic failed:", reason);
      return jsonResponse(known ? ERROR_STATUS[known] : 400, {
        error: known ?? "payout_request_failed",
        message: reason,
      });
    }

    const payoutResponse = await fetch(`${supabaseUrl}/functions/v1/flutterwave-payout`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ payoutId: payout.id }),
    });

    const payoutResult = await payoutResponse.json().catch(() => null);

    if (!payoutResponse.ok || payoutResult?.status !== "success") {
      // The payouts row stays pending so an admin can retry the same reference;
      // nothing was debited (the ledger debit is written by transfer.completed).
      return jsonResponse(payoutResponse.status === 200 ? 502 : payoutResponse.status, {
        error: payoutResult?.error ?? "payout_transfer_failed",
        payout: {
          id: payout.id,
          reference: payout.reference,
          status: "pending",
        },
      });
    }

    return jsonResponse(200, {
      status: "success",
      message: "Payout requested",
      data: {
        payout_id: payout.id,
        reference: payout.reference,
        amount: payout.amount,
        fee: payout.fee,
        net_amount: payout.net_amount,
        status: payoutResult.data.payout_status,
        transfer_id: payoutResult.data.transfer_id,
        requires_approval: payoutResult.data.requires_approval,
        next_payout_available_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        bank_account: {
          account_name: payout.account_name,
          account_number: payout.account_number,
          bank_name: payout.bank_name,
        },
      },
    });
  } catch (error) {
    return handleCommonError(error, "request-payout");
  }
});
