"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { createMcpToken, revokeMcpToken } from "./actions";

export type McpTokenRow = {
  id: string;
  name: string;
  token_prefix: string;
  created_by: string;
  owner: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

function formatWhen(iso: string | null) {
  if (!iso) return "Never";
  return new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
}

function CopyBlock({ label, text }: { label: string; text: string }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <Label>{label}</Label>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => navigator.clipboard.writeText(text).then(() => toast.success("Copied"))}
        >
          Copy
        </Button>
      </div>
      <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 text-xs">{text}</pre>
    </div>
  );
}

export function TokenManager({ endpoint, tokens }: { endpoint: string; tokens: McpTokenRow[] }) {
  const [isPending, startTransition] = useTransition();
  const [name, setName] = useState("");
  const [newToken, setNewToken] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  // Marked here as soon as the server confirms, so the row does not wait for
  // the revalidated page data to arrive.
  const [revokedIds, setRevokedIds] = useState<Set<string>>(new Set());

  function create(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      const res = await createMcpToken(name);
      if (!res.success || !res.token) {
        toast.error(res.error || "Could not create token");
        return;
      }
      setNewToken(res.token);
      setName("");
    });
  }

  function revoke(id: string) {
    startTransition(async () => {
      const res = await revokeMcpToken(id);
      setConfirmRevoke(null);
      if (!res.success) {
        toast.error(res.error || "Could not revoke token");
        return;
      }
      setRevokedIds((prev) => new Set(prev).add(id));
      toast.success("Token revoked");
    });
  }

  const claudeCode = newToken
    ? `claude mcp add --transport http crm ${endpoint} --header "Authorization: Bearer ${newToken}"`
    : "";
  const jsonConfig = newToken
    ? JSON.stringify(
        { mcpServers: { crm: { type: "http", url: endpoint, headers: { Authorization: `Bearer ${newToken}` } } } },
        null,
        2
      )
    : "";

  return (
    <div className="space-y-6">
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Create a token</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={create} className="space-y-3">
              <div className="space-y-1.5">
                <Label>Name</Label>
                <Input
                  placeholder="e.g. Claude Code on my laptop"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                The token acts as you, with admin rights, for as long as you stay an admin. Keep it
                secret and revoke it if it leaks.
              </p>
              <Button type="submit" disabled={isPending}>
                {isPending ? "Creating..." : "Create token"}
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Endpoint</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <CopyBlock label="MCP server URL (Streamable HTTP)" text={endpoint} />
            <p className="text-xs text-muted-foreground">
              Send the token as <code>Authorization: Bearer &lt;token&gt;</code>. Tools: list_tables,
              describe_table, select_rows, insert_rows, update_rows, delete_rows.
            </p>
          </CardContent>
        </Card>
      </div>

      {newToken && (
        <Card className="border-amber-400">
          <CardHeader>
            <CardTitle className="text-base">Copy your token now — it won&apos;t be shown again</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <CopyBlock label="Token" text={newToken} />
            <CopyBlock label="Claude Code" text={claudeCode} />
            <CopyBlock label="JSON config (Claude Desktop, Cursor, other MCP clients)" text={jsonConfig} />
            <Button type="button" variant="outline" onClick={() => setNewToken(null)}>
              I&apos;ve saved it
            </Button>
          </CardContent>
        </Card>
      )}

      <div className="rounded-md border bg-background">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Token</TableHead>
              <TableHead>Owner</TableHead>
              <TableHead>Created</TableHead>
              <TableHead>Last used</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {tokens.length === 0 && (
              <TableRow>
                <TableCell colSpan={6} className="text-center text-sm text-muted-foreground">
                  No tokens yet.
                </TableCell>
              </TableRow>
            )}
            {tokens.map((t) => (
              <TableRow key={t.id}>
                <TableCell className="font-medium">{t.name}</TableCell>
                <TableCell className="font-mono text-xs">{t.token_prefix}…</TableCell>
                <TableCell>{t.owner}</TableCell>
                <TableCell className="whitespace-nowrap">{formatWhen(t.created_at)}</TableCell>
                <TableCell className="whitespace-nowrap">{formatWhen(t.last_used_at)}</TableCell>
                <TableCell className="text-right">
                  {t.revoked_at || revokedIds.has(t.id) ? (
                    <Badge variant="secondary">Revoked</Badge>
                  ) : confirmRevoke === t.id ? (
                    <div className="flex justify-end gap-2">
                      <Button size="sm" variant="destructive" disabled={isPending} onClick={() => revoke(t.id)}>
                        Confirm revoke
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setConfirmRevoke(null)}>
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <Button size="sm" variant="outline" onClick={() => setConfirmRevoke(t.id)}>
                      Revoke
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
