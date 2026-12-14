"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { generateMcpToken } from "@/lib/mcp/tokens";

async function requireAdmin() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { supabase, user: null };
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single();
  return { supabase, user: profile?.role === "admin" ? user : null };
}

/** Creates a token for the signed-in admin and returns it — the only time it is ever readable. */
export async function createMcpToken(name: string) {
  const { supabase, user } = await requireAdmin();
  if (!user) return { success: false, error: "Only admins can create MCP tokens" };
  const trimmed = name.trim();
  if (!trimmed) return { success: false, error: "Give the token a name" };

  const { token, hash, prefix } = generateMcpToken();
  const { error } = await supabase.from("mcp_tokens").insert({
    name: trimmed.slice(0, 100),
    token_hash: hash,
    token_prefix: prefix,
    created_by: user.id,
  });

  revalidatePath("/admin/mcp");
  if (error) return { success: false, error: error.message };
  return { success: true, token };
}

export async function revokeMcpToken(id: string) {
  const { supabase, user } = await requireAdmin();
  if (!user) return { success: false, error: "Only admins can revoke MCP tokens" };
  const { error } = await supabase
    .from("mcp_tokens")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", id)
    .is("revoked_at", null);
  revalidatePath("/admin/mcp");
  return { success: !error, error: error?.message };
}
