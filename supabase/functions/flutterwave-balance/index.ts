import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { requireUser } from "../_shared/auth.ts";
import {
  handleCommonError,
  handleCorsOptions,
  jsonResponse,
} from "../_shared/utils.ts";
import {
  flutterwaveError,
  flutterwaveOk,
  flutterwaveRequest,
  koboFromNaira,
} from "../_shared/flutterwave.ts";

/**
 * Platform balance, admin only (§15.8). The old Paystack implementation ignored the caller
 * and returned the platform balance to anyone; this one checks the role first.
 */

serve(async (req) => {
  if (req.method === "OPTIONS") return handleCorsOptions();
  if (req.method !== "GET" && req.method !== "POST") {
    return jsonResponse(405, { error: "Method Not Allowed" });
  }

  const auth = await requireUser(req);
  if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

  try {
    const { data: profile } = await auth.supabase
      .from("profiles")
      .select("role")
      .eq("id", auth.user.id)
      .maybeSingle();

    if (profile?.role !== "admin") {
      return jsonResponse(403, { error: "admin_only" });
    }

    const { httpStatus, body } = await flutterwaveRequest("/v3/balances");

    if (!flutterwaveOk(body)) {
      console.error("Flutterwave balances failed:", httpStatus, body);
      return jsonResponse(httpStatus >= 400 ? httpStatus : 502, {
        error: flutterwaveError(body, "balance_failed"),
      });
    }

    const balances = Array.isArray(body.data) ? body.data : [body.data];

    return jsonResponse(200, {
      status: "success",
      data: balances.map((entry: any) => ({
        currency: entry?.currency,
        available: entry?.available_balance,
        ledger: entry?.ledger_balance,
        available_kobo:
          entry?.available_balance == null ? null : koboFromNaira(entry.available_balance),
      })),
    });
  } catch (error) {
    return handleCommonError(error, "flutterwave-balance");
  }
});
