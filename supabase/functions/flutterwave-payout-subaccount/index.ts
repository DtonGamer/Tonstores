import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { requireServiceRole, requireUser } from "../_shared/auth.ts";
import {
  createSupabaseClient,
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
 * A3-FLW payout subaccount (PSA) provisioning (§15.17).
 *
 * A PSA is a NGN wallet held under the merchant account, one per seller, with its
 * own virtual account number (nuban). It is the destination for `wallet_sweep`
 * and the source for a seller's own withdrawal. `flutterwave-wallet-sweep` only
 * touches sellers whose PSA already exists, so this is the prerequisite step.
 *
 * - Idempotent: a seller that already has `flw_wallet_barter_id` gets the stored
 *   wallet back (refreshed from Flutterwave when the reference is known) and
 *   nothing is created twice.
 * - Service role may provision any seller; an authenticated seller may provision
 *   only their own wallet. The wallet name/email come from the seller's profile
 *   unless an admin passes overrides, and the seller can never choose the amount
 *   or destination of money — only the wallet's own identity.
 * - The Flutterwave response is the source of truth: `account_reference`,
 *   `barter_id` and `nuban` are stored, never invented locally.
 *
 * Body: { sellerId: string, account_name?: string, email?: string, mobile?: string }
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Wallet = {
  account_reference: string | null;
  barter_id: string | null;
  nuban: string | null;
  bank_name: string | null;
  bank_code: string | null;
  status: string | null;
  balance?: unknown;
};

function walletFrom(data: any): Wallet {
  return {
    account_reference: data?.account_reference ?? null,
    barter_id: data?.barter_id == null ? null : String(data.barter_id),
    nuban: data?.nuban ?? null,
    bank_name: data?.bank_name ?? null,
    bank_code: data?.bank_code ?? null,
    status: data?.status ?? null,
  };
}

/** Phone numbers go to Flutterwave as digits only, and only when plausible. */
function normaliseMobile(value: unknown): string | undefined {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits : undefined;
}

async function fetchBalance(accountReference: string): Promise<unknown> {
  const { body } = await flutterwaveRequest(
    `/v3/payout-subaccounts/${encodeURIComponent(accountReference)}/balances`,
  );
  return flutterwaveOk(body) ? body?.data ?? body : null;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return handleCorsOptions();
  if (req.method !== "POST") return jsonResponse(405, { error: "Method Not Allowed" });

  const supabase = createSupabaseClient();
  if (!supabase) return jsonResponse(500, { error: "server_misconfigured" });

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(400, { error: "Invalid JSON body" });
  }

  const sellerId: string | undefined = body?.sellerId;
  if (!sellerId || !UUID_RE.test(sellerId)) {
    return jsonResponse(400, { error: "A valid sellerId is required" });
  }

  const isService = requireServiceRole(req);
  if (!isService) {
    const auth = await requireUser(req);
    if (!auth.ok) return jsonResponse(auth.status, { error: auth.error });
    if (auth.user.id !== sellerId) {
      return jsonResponse(403, { error: "forbidden" });
    }
  }

  try {
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select(
        "id, user_type, business_name, phone_number, email, email_support, flw_wallet_reference, flw_wallet_barter_id, flw_wallet_nuban",
      )
      .eq("id", sellerId)
      .maybeSingle();

    if (profileError) throw profileError;
    if (!profile) return jsonResponse(404, { error: "seller_not_found" });

    // Already provisioned: return the stored wallet, refreshed when possible.
    if (profile.flw_wallet_barter_id) {
      const stored: Wallet = {
        account_reference: profile.flw_wallet_reference ?? null,
        barter_id: String(profile.flw_wallet_barter_id),
        nuban: profile.flw_wallet_nuban ?? null,
        bank_name: null,
        bank_code: null,
        status: "ACTIVE",
      };

      if (profile.flw_wallet_reference) {
        const { body: fetched } = await flutterwaveRequest(
          `/v3/payout-subaccounts/${encodeURIComponent(profile.flw_wallet_reference)}`,
        );
        const fresh = Array.isArray(fetched?.data) ? fetched.data[0] : fetched?.data;
        if (flutterwaveOk(fetched) && fresh) {
          Object.assign(stored, walletFrom(fresh));
          stored.balance = await fetchBalance(profile.flw_wallet_reference).catch(() => null);
        }
      }

      return jsonResponse(200, { status: "exists", wallet: stored });
    }

    // Email is required by Flutterwave. profiles.email is the auth address, and
    // it is the same column the signup trigger writes, so no auth-admin lookup
    // (and no extra failure mode) is needed.
    const email: string | undefined =
      body?.email ?? profile.email ?? profile.email_support ?? undefined;
    if (!email) return jsonResponse(422, { error: "seller_email_required" });

    const accountName: string =
      body?.account_name ?? profile.business_name ?? email.split("@")[0];
    const mobile = normaliseMobile(body?.mobile ?? profile.phone_number);

    const { httpStatus, body: result } = await flutterwaveRequest("/v3/payout-subaccounts", {
      method: "POST",
      body: {
        account_name: accountName,
        email,
        country: "NG",
        ...(mobile ? { mobilenumber: mobile } : {}),
      },
    });

    if (!flutterwaveOk(result) || !result?.data?.barter_id) {
      console.error("Payout subaccount creation rejected:", httpStatus, result);
      // 400/409 usually means the wallet already exists on Flutterwave's side
      // without a local row (created in the dashboard). Surface the message; the
      // dashboard reference can be stored by an admin instead of guessing.
      return jsonResponse(httpStatus >= 400 ? httpStatus : 502, {
        error: flutterwaveError(result, "payout_subaccount_rejected"),
      });
    }

    const wallet = walletFrom(result.data);

    const { error: updateError } = await supabase
      .from("profiles")
      .update({
        flw_wallet_reference: wallet.account_reference,
        flw_wallet_barter_id: wallet.barter_id,
        flw_wallet_nuban: wallet.nuban,
        updated_at: new Date().toISOString(),
      })
      .eq("id", sellerId);

    if (updateError) {
      // The wallet exists at Flutterwave; failing to persist it is only
      // recoverable by an admin, so say so instead of reporting success.
      throw new Error(`wallet_created_but_not_stored: ${updateError.message}`);
    }

    if (wallet.account_reference) {
      wallet.balance = await fetchBalance(wallet.account_reference).catch(() => null);
    }

    return jsonResponse(201, { status: "created", wallet });
  } catch (error) {
    return handleCommonError(error, "flutterwave-payout-subaccount");
  }
});
