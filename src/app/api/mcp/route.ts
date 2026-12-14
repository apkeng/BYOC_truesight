import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { authenticateMcpToken, type McpCaller } from "@/lib/mcp/tokens";
import { MCP_TOOLS, McpToolError, runMcpTool } from "@/lib/mcp/tools";

/**
 * Admin MCP gateway — the Model Context Protocol over Streamable HTTP, answering
 * every request with plain JSON (no SSE stream, no server-initiated messages,
 * no sessions). Authenticated by a personal token from Admin > MCP Gateway:
 *
 *   Authorization: Bearer crm_mcp_...
 *
 * proxy.ts lets /api/mcp through without a browser session; the token check
 * here is the only gate.
 */

export const dynamic = "force-dynamic";

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "crm-admin-gateway", version: "1.0.0" };
const MAX_AUDIT_ARGS_CHARS = 20_000;

type JsonRpcRequest = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: Record<string, unknown> };

function rpcResult(id: JsonRpcRequest["id"], result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}
function rpcError(id: JsonRpcRequest["id"], code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

async function audit(
  caller: McpCaller,
  tool: string,
  args: Record<string, unknown>,
  outcome: { table?: string; rowCount?: number; error?: string }
) {
  const json = JSON.stringify(args);
  const stored = json.length > MAX_AUDIT_ARGS_CHARS ? { truncated: true, preview: json.slice(0, MAX_AUDIT_ARGS_CHARS) } : args;
  const { error } = await createAdminClient().from("mcp_audit_log").insert({
    token_id: caller.tokenId,
    user_id: caller.userId,
    tool,
    table_name: outcome.table ?? (typeof args.table === "string" ? args.table : null),
    arguments: stored,
    row_count: outcome.rowCount ?? null,
    error: outcome.error ?? null,
  });
  if (error) console.error("[mcp] audit log write failed:", error.message);
}

async function handle(msg: JsonRpcRequest, caller: McpCaller) {
  const params = msg.params ?? {};
  switch (msg.method) {
    case "initialize": {
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      return rpcResult(msg.id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "Direct read/write access to this CRM's database tables, as an admin. Start with list_tables and describe_table. " +
          "update_rows/delete_rows need filters and refuse to touch more rows than max_rows (default 1): count with dry_run first. " +
          "Writes bypass the app's workflows and cadence triggers. Every call is audit-logged.",
      });
    }
    case "ping":
      return rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, { tools: MCP_TOOLS });
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
      if (!MCP_TOOLS.some((t) => t.name === name)) return rpcError(msg.id, -32602, `Unknown tool '${name}'`);
      try {
        const outcome = await runMcpTool(name, args);
        await audit(caller, name, args, outcome);
        return rpcResult(msg.id, {
          content: [{ type: "text", text: JSON.stringify(outcome.result, null, 2) }],
          isError: false,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!(err instanceof McpToolError)) console.error("[mcp] tool failed:", err);
        await audit(caller, name, args, { error: message });
        // Tool failures are results, not protocol errors, so the agent can read and recover.
        return rpcResult(msg.id, { content: [{ type: "text", text: message }], isError: true });
      }
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

function isRequest(m: unknown): m is JsonRpcRequest {
  return !!m && typeof m === "object" && typeof (m as JsonRpcRequest).method === "string";
}

export async function POST(request: Request) {
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.match(/^Bearer\s+(\S+)$/i)?.[1];
  const caller = token ? await authenticateMcpToken(token) : null;
  if (!caller) {
    return NextResponse.json(rpcError(null, -32001, "Missing, revoked or non-admin MCP token"), {
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer realm="crm-mcp"' },
    });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(rpcError(null, -32700, "Parse error"), { status: 400 });
  }

  const batch = Array.isArray(body);
  const raw: unknown[] = batch ? (body as unknown[]) : [body];
  if (raw.length === 0 || !raw.every(isRequest)) {
    return NextResponse.json(rpcError(null, -32600, "Invalid request"), { status: 400 });
  }
  const messages = raw as JsonRpcRequest[];

  // Requests carry an id; notifications (e.g. notifications/initialized) do not and get no reply.
  const replies = [];
  for (const msg of messages) {
    if (msg.id === undefined) continue;
    replies.push(await handle(msg, caller));
  }
  if (replies.length === 0) return new Response(null, { status: 202 });
  return NextResponse.json(batch ? replies : replies[0]);
}

export async function GET() {
  // No server-to-client stream is offered.
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

export async function DELETE() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}
