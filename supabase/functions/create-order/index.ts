import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { jsonResponse, handleCorsOptions } from "../_shared/utils.ts";
import { requireUser } from "../_shared/auth.ts";

// Deploy with verify_jwt = true. The caller becomes orders.user_id.
// Request:  { catalogId, checkoutKey, customer:{...}, items:[{productId, quantity}] }
// Response: { status:true, data:{ order } }
// Everything else in the body (including dev_mode, userId, prices, statuses) is ignored.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// SQL exception code -> [http status, message shown to the buyer]
const KNOWN_ERRORS: Record<string, [number, string]> = {
  invalid_customer_name:    [400, "Please enter your full name."],
  invalid_customer_email:   [400, "Please enter a valid email address."],
  invalid_customer_phone:   [400, "Please enter a valid phone number."],
  invalid_customer_address: [400, "The delivery address is too long."],
  invalid_delivery_notes:   [400, "The delivery notes are too long."],
  invalid_social_source:    [400, "Invalid social media source."],
  invalid_items:            [400, "Your cart is empty or has too many items."],
  duplicate_items:          [400, "Your cart has duplicate items."],
  invalid_quantity:         [400, "One or more quantities are invalid."],
  invalid_total:            [400, "This order total is not valid."],
  order_too_large:          [400, "This order is too large."],
  catalog_unavailable:      [404, "This store is not available right now."],
  product_not_in_catalog:   [400, "Some items in your cart are no longer available."],
  product_unavailable:      [409, "Some items in your cart are out of stock."],
  insufficient_stock:       [409, "Some items do not have enough stock for the quantity you chose."],
  checkout_key_conflict:    [409, "Your cart changed. Please restart checkout."],
};

const fail = (status: number, error: string, message: string) =>
  jsonResponse(status, { status: false, error, message });

serve(async (req) => {
  if (req.method === "OPTIONS") return handleCorsOptions();
  if (req.method !== "POST") return fail(405, "method_not_allowed", "Method not allowed.");

  const auth = await requireUser(req);
  if (!auth.ok) {
    return fail(
      auth.status,
      auth.error,
      auth.status === 401 ? "Please sign in to place an order." : "Server configuration error.",
    );
  }
  if (auth.user.is_anonymous) return fail(401, "unauthenticated", "Please sign in to place an order.");

  let body: any;
  try {
    body = await req.json();
  } catch {
    return fail(400, "invalid_json", "Invalid request.");
  }

  const { catalogId, checkoutKey, customer, items } = body ?? {};
  if (typeof catalogId !== "string" || !UUID.test(catalogId)) return fail(400, "invalid_catalog", "Invalid store.");
  if (typeof checkoutKey !== "string" || !UUID.test(checkoutKey)) return fail(400, "invalid_checkout_key", "Invalid checkout session.");
  if (!customer || typeof customer !== "object" || Array.isArray(customer)) return fail(400, "invalid_customer", "Missing customer details.");
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) {
    return fail(400, "invalid_items", KNOWN_ERRORS.invalid_items[1]);
  }

  const lines: { product_id: string; quantity: number }[] = [];
  for (const it of items) {
    if (
      !it || typeof it.productId !== "string" || !UUID.test(it.productId) ||
      !Number.isInteger(it.quantity) || it.quantity < 1
    ) {
      return fail(400, "invalid_items", KNOWN_ERRORS.invalid_items[1]);
    }
    lines.push({ product_id: it.productId, quantity: it.quantity });
  }

  // Only whitelisted customer fields are forwarded.
  const pick = (k: string) => (typeof customer[k] === "string" ? customer[k] : "");
  const cleanCustomer = {
    customer_name: pick("customer_name"),
    customer_email: pick("customer_email"),
    customer_phone: pick("customer_phone"),
    customer_address: pick("customer_address"),
    delivery_notes: pick("delivery_notes"),
    social_media_source: pick("social_media_source"),
  };

  const { data, error } = await auth.supabase.rpc("create_order", {
    p_user_id: auth.user.id,
    p_catalog_id: catalogId,
    p_checkout_key: checkoutKey,
    p_customer: cleanCustomer,
    p_items: lines,
  });

  if (error) {
    const code = (error.message ?? "").trim();
    const known = KNOWN_ERRORS[code];
    if (known) return fail(known[0], code, known[1]);
    console.error("create-order failed:", error.code, error.message); // no customer data logged
    return fail(500, "create_order_failed", "We could not create your order. Please try again.");
  }

  return jsonResponse(200, { status: true, data: { order: data } });
});
