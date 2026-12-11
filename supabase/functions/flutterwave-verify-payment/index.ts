import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { requireUser } from "../_shared/auth.ts";
import {
  handleCommonError,
  handleCorsOptions,
  jsonResponse,
} from "../_shared/utils.ts";
import { chargeMatchesOrder, markOrderPaid } from "../_shared/orders.ts";
import {
  flutterwaveError,
  flutterwaveOk,
  flutterwaveRequest,
} from "../_shared/flutterwave.ts";

/**
 * Server-side verification, the fallback when the webhook is missed (§15.8).
 *
 * The browser may pass ?status=successful&tx_ref=... on the redirect; that is
 * never trusted. We ask Flutterwave, then check status, currency, reference and
 * amount against the order before marking it paid/held.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

serve(async (req) => {
  if (req.method === "OPTIONS") return handleCorsOptions();
  if (req.method !== "POST" && req.method !== "GET") {
    return jsonResponse(405, { error: "Method Not Allowed" });
  }

  const auth = await requireUser(req);
  if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

  const url = new URL(req.url);
  let orderId = url.searchParams.get("orderId") ?? undefined;

  if (req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    orderId = body?.orderId ?? orderId;
  }

  if (!orderId || !UUID_RE.test(orderId)) {
    return jsonResponse(400, { error: "A valid orderId is required" });
  }

  const supabase = auth.supabase;

  try {
    const { data: order, error } = await supabase
      .from("orders")
      .select(
        "id, user_id, catalog_id, status, payment_status, payment_reference, total_amount",
      )
      .eq("id", orderId)
      .maybeSingle();

    if (error || !order) return jsonResponse(404, { error: "Order not found" });

    if (order.user_id !== auth.user.id) {
      const { data: profile } = await supabase
        .from("profiles")
        .select("role")
        .eq("id", auth.user.id)
        .maybeSingle();
      if (profile?.role !== "admin") {
        return jsonResponse(403, { error: "not_your_order" });
      }
    }

    if (order.payment_status === "paid") {
      return jsonResponse(200, {
        status: "success",
        data: { updated: false, payment_status: "paid", order_status: order.status },
      });
    }

    if (!order.payment_reference) {
      return jsonResponse(409, {
        status: "success",
        data: { updated: false, reason: "no_payment_reference" },
      });
    }

    const { httpStatus, body: result } = await flutterwaveRequest(
      `/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(order.payment_reference)}`,
    );

    if (!flutterwaveOk(result)) {
      console.error("Flutterwave verify failed:", httpStatus, result);
      return jsonResponse(httpStatus >= 400 ? httpStatus : 502, {
        error: flutterwaveError(result, "verification_failed"),
      });
    }

    const transaction = Array.isArray(result.data) ? result.data[0] : result.data;

    if (!transaction) {
      return jsonResponse(404, { error: "transaction_not_found" });
    }

    const mismatch = chargeMatchesOrder(transaction, order);
    if (mismatch) {
      // Not paid (yet), or paid something different: never change order state.
      return jsonResponse(200, {
        status: "success",
        data: {
          updated: false,
          reason: mismatch,
          provider_status: transaction.status,
          payment_status: order.payment_status,
          order_status: order.status,
        },
      });
    }

    const { updated } = await markOrderPaid(supabase, order, {
      id: transaction.id,
      tx_ref: transaction.tx_ref,
    });

    return jsonResponse(200, {
      status: "success",
      data: {
        updated,
        payment_status: "paid",
        order_status: "paid",
        amount: transaction.amount,
        currency: transaction.currency,
      },
    });
  } catch (error) {
    return handleCommonError(error, "flutterwave-verify-payment");
  }
});
