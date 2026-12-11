import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { requireUser } from "../_shared/auth.ts";
import {
  handleCommonError,
  handleCorsOptions,
  jsonResponse,
} from "../_shared/utils.ts";
import {
  checkoutAmountNaira,
} from "../_shared/orders.ts";
import {
  flutterwaveError,
  flutterwaveOk,
  flutterwaveRequest,
  nairaAmount,
} from "../_shared/flutterwave.ts";

/**
 * Starts a Flutterwave v3 checkout for one pending order (plan §15.6, §15.8).
 *
 * - JWT required; the caller must be the order's buyer.
 * - The amount comes from the orders row, never from the body.
 * - No `subaccounts[]`: the whole charge lands in the platform balance (§15.2).
 * - v3 speaks naira, the DB stores kobo: amount is Math.ceil(kobo / 100).
 * - Returns the hosted checkout link; the browser only redirects to it.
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

  const orderId: string | undefined = body?.orderId;
  if (!orderId || !UUID_RE.test(orderId)) {
    return jsonResponse(400, { error: "A valid orderId is required" });
  }

  const supabase = auth.supabase;

  let order: any;
  try {
    const { data, error } = await supabase
      .from("orders")
      .select(
        "id, user_id, catalog_id, status, payment_status, total_amount, payment_reference, customer_name, customer_email, customer_phone, is_anonymous_order",
      )
      .eq("id", orderId)
      .maybeSingle();

    if (error || !data) return jsonResponse(404, { error: "Order not found" });
    order = data;
  } catch (error) {
    return handleCommonError(error, "flutterwave-create-checkout: load order");
  }

  if (order.user_id !== auth.user.id) {
    return jsonResponse(403, { error: "not_your_order" });
  }

  if (order.payment_status === "paid" || order.status === "paid") {
    return jsonResponse(409, { error: "order_already_paid" });
  }

  if (order.status !== "pending" || order.payment_status !== "pending") {
    return jsonResponse(409, { error: "order_not_pending", status: order.status });
  }

  const origin = siteOrigin(req);
  if (!origin) {
    return jsonResponse(500, { error: "site_url_not_configured" });
  }

  const email = order.customer_email || auth.user.email;
  if (!email) return jsonResponse(400, { error: "missing_customer_email" });

  const amountNaira = nairaAmount(order.total_amount);
  if (!Number.isFinite(amountNaira) || amountNaira < 1) {
    return jsonResponse(400, { error: "invalid_order_amount" });
  }

  // A fresh reference per attempt. Settlement resolves an order by
  // payment_reference OR by meta.order_id, so a superseded link can still be
  // matched if a buyer pays an earlier one.
  const txRef = `TS-${order.id.slice(0, 8)}-${Date.now()}`;

  const payload = {
    tx_ref: txRef,
    amount: checkoutAmountNaira(order.total_amount),
    currency: "NGN",
    redirect_url: `${origin}/order-success/${order.id}`,
    customer: {
      email,
      name: order.customer_name || undefined,
      phonenumber: order.customer_phone || undefined,
    },
    customizations: {
      title: "Tonstores",
      description: `Order ${order.id.slice(0, 8)}`,
    },
    meta: {
      order_id: order.id,
      user_id: auth.user.id,
      customer_phone: order.customer_phone,
      is_anonymous: order.is_anonymous_order === true,
    },
  };

  try {
    const { httpStatus, body: result } = await flutterwaveRequest("/v3/payments", {
      method: "POST",
      body: payload,
    });

    if (!flutterwaveOk(result) || !result?.data?.link) {
      console.error("Flutterwave checkout init failed:", httpStatus, result);
      return jsonResponse(httpStatus >= 400 ? httpStatus : 502, {
        error: flutterwaveError(result, "checkout_initialization_failed"),
      });
    }

    const link: string = result.data.link;

    const { error: updateError } = await supabase
      .from("orders")
      .update({
        payment_reference: txRef,
        payment_gateway: "flutterwave",
        updated_at: new Date().toISOString(),
      })
      .eq("id", order.id)
      .eq("status", "pending")
      .eq("payment_status", "pending");

    if (updateError) {
      console.error("Failed to store checkout reference:", updateError);
      return jsonResponse(500, { error: "failed_to_store_reference" });
    }

    return jsonResponse(200, {
      status: "success",
      message: "Checkout initialized",
      data: {
        link,
        tx_ref: txRef,
        reference: txRef,
        order_id: order.id,
        amount: payload.amount,
        currency: "NGN",
      },
    });
  } catch (error) {
    return handleCommonError(error, "flutterwave-create-checkout");
  }
});
