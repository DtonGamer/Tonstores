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
} from "../_shared/flutterwave.ts";

/**
 * Server-side seller KYC for Flutterwave (§15.8): bank list, account-name
 * resolution, and marking the seller verified. The browser no longer writes
 * payment_accounts or profiles.kyc_* itself (migration 20261201002000).
 *
 * Flutterwave resolves an account name from account_number + bank_code. No BVN
 * is sent anywhere: the payout rail does not require one.
 *
 * GET                       -> bank list
 * POST { action: "banks" }  -> bank list
 * POST { action: "resolve", account_number, bank_code, bank_name? }
 * POST { action: "verify",  account_number, bank_code, bank_name? }
 */

const ACCOUNT_RE = /^\d{10}$/;

type Bank = { code: string; name: string };

let bankCache: Bank[] | null = null;

async function loadBanks(): Promise<Bank[]> {
  if (bankCache) return bankCache;

  const { body } = await flutterwaveRequest("/v3/banks/NG");
  if (!flutterwaveOk(body) || !Array.isArray(body.data)) {
    throw new Error(flutterwaveError(body, "bank_list_failed"));
  }

  bankCache = body.data
    .filter((bank: any) => bank?.code && bank?.name)
    .map((bank: any) => ({ code: String(bank.code), name: String(bank.name) }));

  return bankCache;
}

async function resolveAccount(accountNumber: string, bankCode: string) {
  const { body } = await flutterwaveRequest("/v3/accounts/resolve", {
    method: "POST",
    body: { account_number: accountNumber, account_bank: bankCode },
  });

  if (!flutterwaveOk(body) || !body.data?.account_name) {
    throw new Error(flutterwaveError(body, "account_resolution_failed"));
  }

  return {
    account_name: String(body.data.account_name),
    account_number: String(body.data.account_number ?? accountNumber),
    bank_code: bankCode,
  };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return handleCorsOptions();
  if (req.method !== "GET" && req.method !== "POST") {
    return jsonResponse(405, { error: "Method Not Allowed" });
  }

  const auth = await requireUser(req);
  if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });

  const body: any = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const action: string = req.method === "GET" ? "banks" : String(body?.action ?? "resolve");

  try {
    if (action === "banks") {
      const banks = await loadBanks();
      return jsonResponse(200, {
        status: "success",
        data: banks,
        meta: { total: banks.length },
      });
    }

    const accountNumber = String(body?.account_number ?? "");
    const bankCode = String(body?.bank_code ?? "");

    if (!ACCOUNT_RE.test(accountNumber)) {
      return jsonResponse(400, { error: "invalid_account_number" });
    }
    if (!/^\d{3,6}$/.test(bankCode)) {
      return jsonResponse(400, { error: "invalid_bank_code" });
    }

    const banks = await loadBanks().catch(() => [] as Bank[]);
    const bankName =
      String(body?.bank_name ?? "") ||
      banks.find((bank) => bank.code === bankCode)?.name ||
      bankCode;

    const resolved = await resolveAccount(accountNumber, bankCode);

    const { error: accountError } = await auth.supabase
      .from("payment_accounts")
      .upsert(
        {
          profile_id: auth.user.id,
          account_number: accountNumber,
          bank_code: bankCode,
          bank_name: bankName,
          account_name: resolved.account_name,
          resolved_account_name: resolved.account_name,
          resolved_at: new Date().toISOString(),
        },
        { onConflict: "profile_id" },
      );

    if (accountError) {
      console.error("Failed to store payment account:", accountError);
      return jsonResponse(500, { error: "failed_to_store_payment_account" });
    }

    if (action === "resolve") {
      return jsonResponse(200, {
        status: "success",
        message: "Account resolved",
        data: { ...resolved, bank_name: bankName, kyc_verified: false },
      });
    }

    if (action !== "verify") {
      return jsonResponse(400, { error: "unknown_action" });
    }

    const now = new Date().toISOString();
    const { error: profileError } = await auth.supabase
      .from("profiles")
      .update({ kyc_verified: true, kyc_verified_at: now, updated_at: now })
      .eq("id", auth.user.id);

    if (profileError) {
      console.error("Failed to mark profile verified:", profileError);
      return jsonResponse(500, { error: "failed_to_update_profile" });
    }

    return jsonResponse(200, {
      status: "success",
      message: "Seller verified",
      data: {
        ...resolved,
        bank_name: bankName,
        kyc_verified: true,
        kyc_verified_at: now,
      },
    });
  } catch (error) {
    if (error instanceof Error && /_failed$/.test(error.message)) {
      return jsonResponse(400, { error: error.message });
    }
    return handleCommonError(error, "flutterwave-kyc");
  }
});
