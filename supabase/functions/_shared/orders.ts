/**
 * Order settlement shared by the Flutterwave webhook, verify and receipt
 * functions. Confirmation is server-side only: the browser never writes order
 * payment state (migration 20261201001000).
 *
 * The seller ledger is NOT credited here. Under A2/A3 the credit happens in
 * release_escrow(), once, when the buyer confirms delivery.
 */

import { koboFromNaira, nairaAmount } from "./flutterwave.ts";

export type OrderRow = {
  id: string;
  status: string;
  payment_status: string;
  payment_reference: string | null;
  total_amount: number;
  catalog_id: string | null;
  user_id: string | null;
};

/**
 * Validates a verified v3 transaction against the order it claims to pay.
 * The order may be matched by its current payment_reference or, when the buyer
 * paid a superseded checkout link, by the order id we put in meta at creation.
 */
export function chargeMatchesOrder(data: any, order: OrderRow): string | null {
  if (data?.status !== "successful") return "transaction_not_successful";
  if (String(data?.currency ?? "").toUpperCase() !== "NGN") return "wrong_currency";

  const matchesReference = data?.tx_ref === order.payment_reference;
  const matchesMeta = String(data?.meta?.order_id ?? "") === order.id;
  if (!matchesReference && !matchesMeta) return "tx_ref_mismatch";

  const paidKobo = koboFromNaira(data?.amount);
  // nairaAmount rounds the order up to whole naira, so the charge may be up to
  // one naira above the kobo total (plan §15.7 item 1).
  if (paidKobo < order.total_amount) return "amount_below_order_total";
  if (paidKobo > order.total_amount + 100) return "amount_above_order_total";

  return null;
}

/**
 * Moves a pending order to paid/held exactly once. Safe to call from the
 * webhook, verify, receipt and reconcile paths concurrently.
 */
export async function markOrderPaid(
  supabase: any,
  order: Pick<OrderRow, "id">,
  transaction: { id?: string | number | null; tx_ref: string },
): Promise<{ updated: boolean }> {
  const now = new Date().toISOString();

  const { data: updated, error } = await supabase
    .from("orders")
    .update({
      status: "paid",
      payment_status: "paid",
      escrow_status: "held",
      payment_date: now,
      payment_gateway: "flutterwave",
      payment_reference: transaction.tx_ref,
      transaction_reference: transaction.id == null ? transaction.tx_ref : String(transaction.id),
      updated_at: now,
    })
    .eq("id", order.id)
    .eq("status", "pending")
    .eq("payment_status", "pending")
    .select("id");

  if (error) throw error;
  if ((updated?.length ?? 0) === 0) return { updated: false };

  // Stock is deducted once, after payment is confirmed.
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (supabaseUrl && serviceKey) {
    try {
      const response = await fetch(`${supabaseUrl}/functions/v1/update-stock`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ orderId: order.id }),
      });
      if (!response.ok) {
        console.error("update-stock failed:", response.status, await response.text());
      }
    } catch (error) {
      console.error("update-stock request failed:", error);
    }
  }

  return { updated: true };
}

/** The exact amount, in naira, that create-checkout will ask the buyer to pay. */
export function checkoutAmountNaira(totalAmountKobo: number): number {
  return nairaAmount(totalAmountKobo);
}
