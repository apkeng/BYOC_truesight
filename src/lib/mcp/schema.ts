import "server-only";

/**
 * Which tables the MCP gateway exposes, and how.
 *
 * This is an allowlist on purpose: the Supabase project can hold tables that
 * belong to other apps, and some CRM tables must not be written directly —
 * custom_fields rows are created through an RPC that also adds the real
 * column, profiles are tied to auth.users, and the logs are history.
 * Tables missing from the live database are simply not offered.
 */
export const MCP_TABLES: Record<string, "read" | "write"> = {
  organizations: "write",
  leads: "write",
  meetings: "write",
  demos: "write",
  contracts: "write",
  invoices: "write",
  revenues: "write",
  lead_lists: "write",
  lead_list_members: "write",
  picklist_values: "write",
  field_permissions: "write",
  page_layouts: "write",
  workflows: "write",
  email_templates: "write",
  email_alerts: "write",
  cadences: "write",
  cadence_steps: "write",
  cadence_triggers: "write",
  cadence_enrollments: "write",
  notifications: "write",
  profiles: "read",
  custom_fields: "read",
  email_log: "read",
  cadence_step_runs: "read",
};

export type McpColumn = {
  name: string;
  type: string;
  required: boolean;
  default?: unknown;
  primaryKey: boolean;
  foreignKey?: string;
  enum?: unknown[];
  description?: string;
};

export type McpTable = {
  name: string;
  access: "read" | "write";
  description?: string;
  columns: McpColumn[];
};

type OpenApiProperty = {
  type?: string;
  format?: string;
  default?: unknown;
  description?: string;
  enum?: unknown[];
};
type OpenApiDefinition = {
  description?: string;
  required?: string[];
  properties?: Record<string, OpenApiProperty>;
};

let cache: { at: number; tables: Map<string, McpTable> } | null = null;
// Short, because admins add custom fields (real columns) from the app.
const CACHE_MS = 60_000;

/** Live column metadata for the allowed tables, read from PostgREST's OpenAPI spec. */
export async function getMcpTables(): Promise<Map<string, McpTable>> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.tables;

  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/`, {
    headers: { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/openapi+json" },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Could not read the database schema (HTTP ${res.status})`);
  const spec = (await res.json()) as { definitions?: Record<string, OpenApiDefinition> };

  const tables = new Map<string, McpTable>();
  for (const [name, access] of Object.entries(MCP_TABLES)) {
    const def = spec.definitions?.[name];
    if (!def?.properties) continue;
    const required = new Set(def.required ?? []);
    tables.set(name, {
      name,
      access,
      description: def.description,
      columns: Object.entries(def.properties).map(([col, p]) => {
        const notes = p.description ?? "";
        const fk = notes.match(/<fk table='([^']+)' column='([^']+)'\/>/);
        const description = notes
          .replace(/Note:\s*\nThis is a (Primary|Foreign) Key[^<]*<(pk|fk)[^>]*\/>/g, "")
          .trim();
        return {
          name: col,
          type: p.format ?? p.type ?? "unknown",
          // "required" in the spec means NOT NULL; a default makes it optional on insert.
          required: required.has(col) && p.default === undefined,
          ...(p.default !== undefined ? { default: p.default } : {}),
          primaryKey: notes.includes("<pk/>"),
          ...(fk ? { foreignKey: `${fk[1]}.${fk[2]}` } : {}),
          ...(p.enum ? { enum: p.enum } : {}),
          ...(description ? { description } : {}),
        };
      }),
    });
  }

  cache = { at: Date.now(), tables };
  return tables;
}
