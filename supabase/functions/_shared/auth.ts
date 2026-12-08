import { createSupabaseClient } from "./utils.ts";

export type AuthResult =
  | {
      ok: true;
      user: { id: string; email?: string | null; is_anonymous?: boolean };
      supabase: NonNullable<ReturnType<typeof createSupabaseClient>>;
    }
  | { ok: false; status: 401 | 500; error: string };

/**
 * Derives the caller from the JWT in the Authorization header.
 * Never reads a user id from the request body.
 */
/**
 * For internal function-to-function calls (payout execution, wallet sweep).
 * The caller must present the service role key and nothing else is trusted from
 * the body: the function reads the payout row, not a client-supplied amount.
 */
export function requireServiceRole(req: Request): boolean {
  const expected = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const header = req.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!expected || !match) return false;
  return match[1] === expected;
}

export async function requireUser(req: Request): Promise<AuthResult> {
  const supabase = createSupabaseClient();
  if (!supabase) return { ok: false, status: 500, error: "server_misconfigured" };

  const header = req.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return { ok: false, status: 401, error: "unauthenticated" };

  const { data, error } = await supabase.auth.getUser(match[1]);
  if (error || !data?.user) return { ok: false, status: 401, error: "unauthenticated" };

  return { ok: true, user: data.user, supabase };
}
