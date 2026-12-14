import { headers } from "next/headers";
import { createClient } from "@/lib/supabase/server";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { MCP_TABLES } from "@/lib/mcp/schema";
import { TokenManager, type McpTokenRow } from "./token-manager";

type AuditRow = {
  id: number;
  tool: string;
  table_name: string | null;
  row_count: number | null;
  error: string | null;
  created_at: string;
  user_id: string | null;
};

function formatWhen(iso: string) {
  return new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
}

export default async function McpGatewayAdminPage() {
  const supabase = await createClient();
  const [{ data: tokens }, { data: audit }, { data: profiles }] = await Promise.all([
    supabase
      .from("mcp_tokens")
      .select("id, name, token_prefix, created_by, created_at, last_used_at, revoked_at")
      .order("created_at", { ascending: false }),
    supabase
      .from("mcp_audit_log")
      .select("id, tool, table_name, row_count, error, created_at, user_id")
      .order("created_at", { ascending: false })
      .limit(50),
    supabase.from("profiles").select("id, full_name, email"),
  ]);

  const names = new Map(
    ((profiles as { id: string; full_name: string | null; email: string | null }[]) || []).map((p) => [
      p.id,
      p.full_name || p.email || "Unknown",
    ])
  );

  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
  const endpoint = `${proto}://${host}/api/mcp`;

  const writable = Object.entries(MCP_TABLES).filter(([, a]) => a === "write").map(([t]) => t);
  const readOnly = Object.entries(MCP_TABLES).filter(([, a]) => a === "read").map(([t]) => t);

  return (
    <div className="space-y-10">
      <div className="space-y-3">
        <h1 className="text-2xl font-semibold">MCP Gateway</h1>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Connect your own AI agent or harness (Claude Code, Claude Desktop, or any MCP client) to this
          CRM&apos;s database. The agent can list tables, read rows, and insert, update or delete rows
          with your admin rights. Updates and deletes must name a filter and refuse to touch more rows
          than the agent says it expects. Changes made this way skip workflows and cadence triggers,
          which only run when a record is saved in the app. Every call is logged below.
        </p>
        <p className="max-w-3xl text-xs text-muted-foreground">
          Writable: {writable.join(", ")}. Read-only: {readOnly.join(", ")}. No raw SQL and no schema changes.
        </p>
      </div>

      <TokenManager
        endpoint={endpoint}
        tokens={((tokens as Omit<McpTokenRow, "owner">[]) || []).map((t) => ({
          ...t,
          owner: names.get(t.created_by) ?? "Unknown",
        }))}
      />

      <div className="space-y-3">
        <h2 className="text-lg font-semibold">Recent activity</h2>
        <div className="rounded-md border bg-background">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Admin</TableHead>
                <TableHead>Tool</TableHead>
                <TableHead>Table</TableHead>
                <TableHead>Rows</TableHead>
                <TableHead>Result</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {((audit as AuditRow[]) || []).length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="text-center text-sm text-muted-foreground">
                    No calls yet.
                  </TableCell>
                </TableRow>
              )}
              {((audit as AuditRow[]) || []).map((a) => (
                <TableRow key={a.id}>
                  <TableCell className="whitespace-nowrap">{formatWhen(a.created_at)}</TableCell>
                  <TableCell>{a.user_id ? names.get(a.user_id) ?? "Unknown" : "—"}</TableCell>
                  <TableCell className="font-mono text-xs">{a.tool}</TableCell>
                  <TableCell>{a.table_name ?? "—"}</TableCell>
                  <TableCell>{a.row_count ?? "—"}</TableCell>
                  <TableCell className="max-w-md truncate text-xs" title={a.error ?? undefined}>
                    {a.error ? <span className="text-destructive">{a.error}</span> : "OK"}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </div>
    </div>
  );
}
