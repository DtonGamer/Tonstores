import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { requireUser } from "../_shared/auth.ts";
import {
  handleCommonError,
  handleCorsOptions,
  jsonResponse,
} from "../_shared/utils.ts";
import { koboFromNaira } from "../_shared/flutterwave.ts";
import {
  flutterwaveError,
  flutterwaveOk,
  flutterwaveRequest,
} from "../_shared/flutterwave.ts";

/**
 * Server-side receipt for a paid order (§15.8). Verifies the transaction with
 * Flutterwave; the returned amount is the provider's, not the browser's.
 *
 * Body: { orderId?: string, reference?: string }
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

  const orderId: string | undefined = body?.orderId;
  let reference: string | undefined = body?.reference;

  try {
    let order: any = null;

    if (orderId) {
      if (!UUID_RE.test(orderId)) return jsonResponse(400, { error: "invalid_order_id" });

      const { data, error } = await auth.supabase
        .from("orders")
        .select("id, user_id, status, payment_status, payment_reference, total_amount, customer_email, customer_name")
        .eq("id", orderId)
        .maybeSingle();

      if (error || !data) return jsonResponse(404, { error: "Order not found" });
      if (data.user_id !== auth.user.id) {
        const { data: profile } = await auth.supabase
          .from("profiles")
          .select("role")
          .eq("id", auth.user.id)
          .maybeSingle();
        if (profile?.role !== "admin") return jsonResponse(403, { error: "not_your_order" });
      }

      order = data;
      reference = data.payment_reference ?? reference;
    }

    if (!reference) return jsonResponse(400, { error: "reference_required" });

    const { httpStatus, body: result } = await flutterwaveRequest(
      `/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
    );

    if (!flutterwaveOk(result)) {
      return jsonResponse(httpStatus >= 400 ? httpStatus : 502, {
        error: flutterwaveError(result, "receipt_verification_failed"),
      });
    }

    const transaction = Array.isArray(result.data) ? result.data[0] : result.data;
    if (!transaction) return jsonResponse(404, { error: "transaction_not_found" });

    return jsonResponse(200, {
      status: "success",
      message: "Receipt",
      data: {
        reference: transaction.tx_ref,
        transaction_id: transaction.id,
        provider_status: transaction.status,
        amount: transaction.amount,
        amount_kobo: koboFromNaira(transaction.amount),
        currency: transaction.currency,
        paid_at: transaction.created_at,
        customer: {
          email: transaction.customer?.email ?? order?.customer_email,
          name: transaction.customer?.name ?? order?.customer_name,
        },
        order_id: order?.id ?? transaction.meta?.order_id ?? null,
      },
    });
  } catch (error) {
    return handleCommonError(error, "flutterwave-transaction-receipt");
  }
});
