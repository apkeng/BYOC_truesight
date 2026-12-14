import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";

const TOKEN_PREFIX = "crm_mcp_";

/** A new random token. Shown to the admin once; only its hash is stored. */
export function generateMcpToken() {
  const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  return { token, hash: hashMcpToken(token), prefix: token.slice(0, TOKEN_PREFIX.length + 6) };
}

// The token is 256 random bits, so a plain SHA-256 is enough: there is nothing
// to brute-force the way there would be with a password.
export function hashMcpToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export type McpCaller = { tokenId: string; userId: string };

/**
 * Resolves a bearer token to its owner. Returns null unless the token exists,
 * is not revoked, and its owner is an admin right now — demoting an admin
 * disables their tokens without anyone having to revoke them.
 */
export async function authenticateMcpToken(token: string): Promise<McpCaller | null> {
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  const admin = createAdminClient();
  const { data: row } = await admin
    .from("mcp_tokens")
    .select("id, created_by, revoked_at")
    .eq("token_hash", hashMcpToken(token))
    .maybeSingle();
  if (!row || row.revoked_at) return null;

  const { data: profile } = await admin
    .from("profiles")
    .select("role")
    .eq("id", row.created_by)
    .maybeSingle();
  if (!profile || profile.role !== "admin") return null;

  await admin.from("mcp_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", row.id);
  return { tokenId: row.id, userId: row.created_by };
}
