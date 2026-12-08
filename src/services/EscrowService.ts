import { supabase } from "@/integrations/supabase/client";

export interface ConfirmDeliveryParams {
  orderId: string;
  userId?: string;
}

export interface EscrowReleaseParams {
  orderId: string;
  adminId?: string;
}

export interface EscrowRefundParams {
  orderId: string;
  adminId?: string;
}

/**
 * Escrow operations.
 *
 * The browser never writes `orders.payment_status` or `orders.escrow_status`:
 * the DB guards (migrations 20261201001000, 20261201002000, 20261201003000 and
 * 20261201004000) reject that, and the seller ledger credit must be written in
 * the same transaction as the release. `public.release_escrow(order_id)`
 * (20261201005000) does both: it marks the order delivered + released and
 * credits the seller ledger once per order. It never calls the payment provider; the seller
 * withdraws through request_payout_atomic().
 */
export const EscrowService = {
  /**
   * Buyer (or admin) confirms delivery and releases the seller's funds.
   */
  async confirmDeliveryAndReleaseFunds({ orderId }: ConfirmDeliveryParams) {
    if (!orderId) {
      console.error("Cannot confirm delivery: Missing order ID");
      return { success: false, error: "Missing order ID" };
    }

    const { data, error } = await supabase.rpc("release_escrow", {
      p_order_id: orderId,
    });

    if (error) {
      console.error("Error confirming delivery:", error);

      const message =
        error.code === "42501" || error.message.includes("forbidden")
          ? "You don't have permission to confirm delivery for this order"
          : error.message === "release_escrow_not_held"
            ? "This order is not waiting on a release"
            : error.message;

      return { success: false, error: message };
    }

    return {
      success: true,
      order: data,
      message: "Delivery confirmed and seller funds released",
    };
  },

  /**
   * Admin release. Same server function, so it is idempotent and identical to
   * the buyer path.
   */
  async adminReleaseEscrowFunds({ orderId }: EscrowReleaseParams) {
    return this.confirmDeliveryAndReleaseFunds({ orderId });
  },

  /**
   * Admin refund. Not implemented: a refund must go through the Flutterwave refund
   * API and then set `escrow_status` server-side. Writing the column from the
   * browser is blocked by the orders guard, and doing it without the refund
   * would leave the buyer's money with the platform.
   */
  async adminRefundEscrowFunds(_: EscrowRefundParams) {
    return {
      success: false,
      error: "Refunds are not implemented yet (Flutterwave refund API, Phase 5)",
    };
  },

  /**
   * Seller ships the order. The orders guard allows the seller to move a paid
   * order to processing/shipped; funds stay in escrow.
   */
  async markOrderAsShipped(orderId: string) {
    if (!orderId) {
      console.error("Cannot mark order as shipped: Missing order ID");
      return { success: false, error: "Missing order ID" };
    }

    try {
      const { data, error } = await supabase
        .from("orders")
        .update({
          status: "shipped",
          updated_at: new Date().toISOString(),
        })
        .eq("id", orderId)
        .select()
        .single();

      if (error) {
        console.error("Error marking order as shipped:", error);
        return { success: false, error: error.message };
      }

      return {
        success: true,
        order: data,
        message: "Order marked as shipped successfully",
      };
    } catch (error) {
      console.error("Error marking order as shipped:", error);
      return { success: false, error };
    }
  },

  /**
   * Escrow summary for a seller: orders where the user owns the catalog, funds
   * still held.
   */
  async getUserEscrowSummary(userId: string) {
    if (!userId) {
      console.error("Cannot get escrow summary: Missing user ID");
      return { success: false, error: "Missing user ID" };
    }

    try {
      const { data: sellerOrders, error: sellerError } = await supabase
        .from("orders")
        .select("id, total_amount, customer_name, created_at, escrow_status, catalogs!inner(user_id)")
        .eq("catalogs.user_id", userId)
        .eq("escrow_status", "held")
        .gt("total_amount", 0);

      if (sellerError) {
        console.error("Error getting seller escrow orders:", sellerError);
        return { success: false, error: sellerError.message };
      }

      const totalHeld =
        sellerOrders?.reduce((sum, order) => sum + (order.total_amount || 0), 0) || 0;

      return {
        success: true,
        summary: {
          heldOrders: sellerOrders || [],
          totalHeldAmount: totalHeld,
          count: sellerOrders?.length || 0,
        },
      };
    } catch (error) {
      console.error("Error getting user escrow summary:", error);
      return { success: false, error };
    }
  },

  /**
   * Order details with escrow status.
   */
  async getOrderWithEscrowStatus(orderId: string) {
    if (!orderId) {
      console.error("Cannot get order: Missing order ID");
      return { success: false, error: "Missing order ID" };
    }

    try {
      const { data, error } = await supabase
        .from("orders")
        .select(`
          *,
          catalogs (
            name,
            slug
          )
        `)
        .eq("id", orderId)
        .single();

      if (error) {
        console.error("Error getting order details:", error);
        return { success: false, error: error.message };
      }

      return { success: true, order: data };
    } catch (error) {
      console.error("Error getting order details:", error);
      return { success: false, error };
    }
  },
};
