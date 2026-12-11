/**
 * Frontend entry point for the Flutterwave edge functions.
 *
 * Every money operation is decided server-side: checkout amounts, payout
 * amounts and references all come from the database, never from this file.
 */

import { callSupabaseFunction } from "@/utils/supabaseFunctions";

export interface AccountResolution {
  account_number: string;
  bank_code: string;
  bank_name?: string;
}

export const flutterwaveService = {
  /** Bank list for the KYC form (Flutterwave v3, NG). */
  getBanks: async () => {
    return callSupabaseFunction("flutterwave-kyc", {}, { method: "GET" });
  },

  /** Resolve the account name for account_number + bank_code. */
  resolveAccount: async (params: AccountResolution) => {
    return callSupabaseFunction("flutterwave-kyc", {
      action: "resolve",
      ...params,
    });
  },

  /** Resolve, store the bank account and mark the seller verified. */
  verifySeller: async (params: AccountResolution) => {
    return callSupabaseFunction("flutterwave-kyc", {
      action: "verify",
      ...params,
    });
  },

  /** Create a Flutterwave checkout link for a pending order. */
  createCheckout: async (orderId: string) => {
    return callSupabaseFunction("flutterwave-create-checkout", { orderId });
  },

  /** Ask the server to verify the order's payment with Flutterwave. */
  verifyPayment: async (orderId: string) => {
    return callSupabaseFunction("flutterwave-verify-payment", { orderId });
  },

  /** Ledger history (provider-neutral). */
  getLedgerHistory: async (userId: string, limit = 20, offset = 0) => {
    return callSupabaseFunction(
      "ledger-history",
      { userId, limit, offset },
      { method: "GET" },
    );
  },

  /** Payout history. */
  getPayoutHistory: async (userId: string, limit = 10, offset = 0) => {
    return callSupabaseFunction(
      "payout-history",
      { userId, limit, offset },
      { method: "GET" },
    );
  },

  /** Request a payout for the signed-in seller (T+1, server-computed amount). */
  requestPayout: async () => {
    return callSupabaseFunction("request-payout", {});
  },

  /** Receipt data for a paid order, verified server-side. */
  getReceipt: async (params: { orderId?: string; reference?: string }) => {
    return callSupabaseFunction("flutterwave-transaction-receipt", params);
  },

  /**
   * Subscription checkout. The server prices the plan and returns a hosted
   * Flutterwave link; activation happens in flutterwave-webhook after the
   * charge is verified.
   */
  createSubscriptionCheckout: async (
    planId: string,
    billingCycle: "monthly" | "yearly",
  ) => {
    return callSupabaseFunction("flutterwave-subscription-checkout", {
      planId,
      billingCycle,
    });
  },
};
