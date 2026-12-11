import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import {
  createSupabaseClient,
  handleCommonError,
  handleCorsOptions,
  jsonResponse,
} from "../_shared/utils.ts";
import {
  flutterwaveOk,
  flutterwaveRequest,
} from "../_shared/flutterwave.ts";

/**
 * Reconciles a still-pending order with what Flutterwave reports (§15.8).
 *
 * - Never marks an order paid; verify/webhook own that.
 * - Cancels only on a positive `failed` / `reversed` provider status, so the
 *   browser cannot fake a cancellation.
 *
 * Body: { orderId: string, cancelled?: boolean }
 *   cancelled = true  -> buyer came back through the cancel link
 *   cancelled = false -> stale-order check (only fails orders older than 30 min)
 */

const STALE_AFTER_MS = 30 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NEGATIVE = new Set(["failed", "reversed", "cancelled"]);

serve(async (req) => {
  if (req.method === "OPTIONS") return handleCorsOptions();
  if (req.method !== "POST") return jsonResponse(405, { error: "Method Not Allowed" });

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(400, { error: "Invalid JSON body" });
  }

  const orderId: string | undefined = body?.orderId;
  const cancelled = body?.cancelled === true;

  if (!orderId || !UUID_RE.test(orderId)) {
    return jsonResponse(400, { error: "A valid orderId is required" });
  }

  const supabase = createSupabaseClient();
  if (!supabase) return jsonResponse(500, { error: "Supabase configuration is missing" });

  try {
    const { data: order, error } = await supabase
      .from("orders")
      .select("id, status, payment_status, payment_reference, created_at")
      .eq("id", orderId)
      .maybeSingle();

    if (error || !order) return jsonResponse(404, { error: "Order not found" });

    if (order.status !== "pending" || order.payment_status !== "pending") {
      return jsonResponse(200, {
        updated: false,
        reason: "already_settled",
        status: order.status,
        payment_status: order.payment_status,
      });
    }

    const ageMs = Date.now() - new Date(order.created_at).getTime();

    let providerStatus: string | null = null;
    if (order.payment_reference) {
      const { body: result } = await flutterwaveRequest(
        `/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(order.payment_reference)}`,
      );
      if (flutterwaveOk(result)) {
        const transaction = Array.isArray(result.data) ? result.data[0] : result.data;
        if (transaction?.status) providerStatus = String(transaction.status);
      }
    }

    if (!providerStatus) {
      return jsonResponse(200, {
        updated: false,
        reason: "needs_reference",
        provider_status: null,
      });
    }

    if (providerStatus === "successful") {
      return jsonResponse(200, {
        updated: false,
        reason: "paid_on_provider",
        provider_status: providerStatus,
        needs_paid_sync: true,
      });
    }

    const isNegative = NEGATIVE.has(providerStatus.toLowerCase());
    let newStatus: "cancelled" | "failed" | null = null;

    if (cancelled && isNegative) {
      newStatus = "cancelled";
    } else if (ageMs > STALE_AFTER_MS && isNegative) {
      newStatus = "failed";
    }

    if (!newStatus) {
      return jsonResponse(200, {
        updated: false,
        reason: "still_in_progress",
        provider_status: providerStatus,
      });
    }

    const { data: updated, error: updateError } = await supabase
      .from("orders")
      .update({
        status: newStatus,
        payment_status: newStatus,
        updated_at: new Date().toISOString(),
      })
      .eq("id", orderId)
      .eq("status", "pending")
      .eq("payment_status", "pending")
      .select("id");

    if (updateError) {
      console.error("Failed to update order:", updateError);
      return jsonResponse(500, { error: "Failed to update order" });
    }

    return jsonResponse(200, {
      updated: (updated?.length ?? 0) > 0,
      status: newStatus,
      payment_status: newStatus,
      provider_status: providerStatus,
    });
  } catch (error) {
    return handleCommonError(error, "flutterwave order reconcile");
  }
});
