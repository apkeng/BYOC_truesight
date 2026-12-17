import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { getMcpTables, type McpTable } from "./schema";
import { OBJECTS } from "@/lib/objects";
import { runWorkflows } from "@/lib/workflows";
import { runRecordTriggeredCadences } from "@/lib/cadences";

/**
 * The gateway's tools. They run with the service role (RLS does not apply),
 * so every input is checked here instead: tables against the allowlist,
 * columns against the live schema, and updates/deletes must carry a filter
 * and may not touch more rows than the caller said to expect.
 *
 * Inserts and updates on a CRM object table (leads, meetings, ...) run the
 * same automation as a save in the UI: on-save workflows, then record-created/
 * record-updated cadence triggers. A caller can pass run_automation: false
 * for a silent data fix. Deletes run nothing, as in the UI.
 */

const FILTER_OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "in", "is", "not_is"] as const;
type FilterOp = (typeof FILTER_OPS)[number];
type Filter = { column: string; op: FilterOp; value?: unknown };

const MAX_SELECT = 500;
const MAX_INSERT = 200;
const MAX_CHANGE = 1000;

/** Tables whose writes fire workflows and cadence triggers, as a UI save does. */
const AUTOMATED_TABLES = new Set<string>(Object.values(OBJECTS).map((o) => o.table));

const runAutomationSchema = {
  type: "boolean",
  default: true,
  description:
    "On CRM record tables (leads, meetings, ...), run the on-save workflows and record-triggered cadences for each written row, exactly as a save in the app does (they can send emails and enrol leads). Pass false for a silent data fix.",
};

/**
 * Fires the save-time automation for rows the gateway just wrote. `previous`
 * maps id -> the row before an update (absent on insert), which "on_change"
 * workflows need. Rows are processed one by one, as the admin import does, so
 * a workflow's field_update on one row cannot race another row's automation.
 * Returns how many rows it ran for.
 */
async function runSaveAutomation(
  db: ReturnType<typeof createAdminClient>,
  tableName: string,
  rows: Record<string, unknown>[],
  previous: Map<string, Record<string, unknown>> | null
): Promise<number> {
  for (const row of rows) {
    const before = previous ? (previous.get(String(row.id)) ?? null) : null;
    await runWorkflows(db, tableName, row, before);
    await runRecordTriggeredCadences(db, tableName, row, previous ? "updated" : "created");
  }
  return rows.length;
}

function wantsAutomation(table: McpTable, args: Record<string, unknown>): boolean {
  if (args.run_automation !== undefined && typeof args.run_automation !== "boolean")
    throw new McpToolError("'run_automation' must be true or false");
  return AUTOMATED_TABLES.has(table.name) && args.run_automation !== false;
}

const filtersSchema = {
  type: "array",
  description:
    "Row filters, all of which must match (AND). 'in' takes an array; 'is'/'not_is' take null, true or false.",
  items: {
    type: "object",
    properties: {
      column: { type: "string" },
      op: { type: "string", enum: FILTER_OPS },
      value: {},
    },
    required: ["column", "op"],
  },
};

export const MCP_TOOLS = [
  {
    name: "list_tables",
    description:
      "List the CRM tables this gateway exposes, whether each is read-only or writable, and their row counts.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "describe_table",
    description:
      "Columns of one table: type, whether required on insert, default, primary/foreign key and allowed enum values. Call this before writing to a table.",
    inputSchema: {
      type: "object",
      properties: { table: { type: "string" } },
      required: ["table"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "select_rows",
    description: `Read rows from a table. Returns at most ${MAX_SELECT} rows plus the total number that match.`,
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string" },
        columns: { type: "array", items: { type: "string" }, description: "Defaults to all columns." },
        filters: filtersSchema,
        order_by: { type: "string" },
        ascending: { type: "boolean", default: true },
        limit: { type: "integer", minimum: 1, maximum: MAX_SELECT, default: 50 },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      required: ["table"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "insert_rows",
    description: `Insert up to ${MAX_INSERT} rows into a writable table. Returns the inserted rows.`,
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string" },
        rows: { type: "array", items: { type: "object" }, minItems: 1, maxItems: MAX_INSERT },
        run_automation: runAutomationSchema,
      },
      required: ["table", "rows"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "update_rows",
    description:
      "Set column values on every row matching the filters (at least one filter is required). Refuses if more rows match than max_rows (default 1) — count first with dry_run or select_rows, then pass max_rows to change several rows on purpose.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string" },
        filters: { ...filtersSchema, minItems: 1 },
        values: { type: "object", description: "Column → new value." },
        max_rows: { type: "integer", minimum: 1, maximum: MAX_CHANGE, default: 1 },
        dry_run: { type: "boolean", default: false, description: "Only report how many rows match." },
        run_automation: runAutomationSchema,
      },
      required: ["table", "filters", "values"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "delete_rows",
    description:
      "Delete every row matching the filters (at least one filter is required). Refuses if more rows match than max_rows (default 1). Use dry_run to count first.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string" },
        filters: { ...filtersSchema, minItems: 1 },
        max_rows: { type: "integer", minimum: 1, maximum: MAX_CHANGE, default: 1 },
        dry_run: { type: "boolean", default: false },
      },
      required: ["table", "filters"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
] as const;

export class McpToolError extends Error {}

export type ToolOutcome = { result: unknown; table?: string; rowCount?: number };

// The few query-builder methods the filters need, typed loosely so one helper
// can serve select/update/delete builders alike.
type Filterable = {
  eq(c: string, v: unknown): Filterable;
  neq(c: string, v: unknown): Filterable;
  gt(c: string, v: unknown): Filterable;
  gte(c: string, v: unknown): Filterable;
  lt(c: string, v: unknown): Filterable;
  lte(c: string, v: unknown): Filterable;
  like(c: string, v: string): Filterable;
  ilike(c: string, v: string): Filterable;
  in(c: string, v: unknown[]): Filterable;
  is(c: string, v: null | boolean): Filterable;
  not(c: string, op: string, v: unknown): Filterable;
};

function applyFilters<T>(query: T, filters: Filter[]): T {
  let q = query as unknown as Filterable;
  for (const f of filters) {
    switch (f.op) {
      case "eq": case "neq": case "gt": case "gte": case "lt": case "lte":
        q = q[f.op](f.column, f.value);
        break;
      case "like": case "ilike":
        if (typeof f.value !== "string") throw new McpToolError(`'${f.op}' on ${f.column} needs a string pattern`);
        q = q[f.op](f.column, f.value);
        break;
      case "in":
        if (!Array.isArray(f.value)) throw new McpToolError(`'in' on ${f.column} needs an array`);
        q = q.in(f.column, f.value);
        break;
      case "is":
      case "not_is":
        if (f.value !== null && typeof f.value !== "boolean")
          throw new McpToolError(`'${f.op}' on ${f.column} takes null, true or false`);
        q = f.op === "is" ? q.is(f.column, f.value) : q.not(f.column, "is", f.value);
        break;
    }
  }
  return q as unknown as T;
}

function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !v) throw new McpToolError(`'${key}' is required`);
  return v;
}

function int(args: Record<string, unknown>, key: string, def: number, min: number, max: number) {
  const v = args[key] ?? def;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max)
    throw new McpToolError(`'${key}' must be an integer from ${min} to ${max}`);
  return v;
}

async function tableFor(args: Record<string, unknown>, needWrite: boolean): Promise<McpTable> {
  const name = str(args, "table");
  const table = (await getMcpTables()).get(name);
  if (!table) throw new McpToolError(`Unknown or unavailable table '${name}'. Call list_tables.`);
  if (needWrite && table.access !== "write") throw new McpToolError(`Table '${name}' is read-only via MCP`);
  return table;
}

function checkColumns(table: McpTable, cols: string[]) {
  const known = new Set(table.columns.map((c) => c.name));
  const bad = cols.filter((c) => !known.has(c));
  if (bad.length) throw new McpToolError(`Unknown column(s) on ${table.name}: ${bad.join(", ")}`);
}

function readFilters(table: McpTable, args: Record<string, unknown>, required: boolean): Filter[] {
  const raw = args.filters ?? [];
  if (!Array.isArray(raw)) throw new McpToolError("'filters' must be an array");
  if (required && raw.length === 0)
    throw new McpToolError("At least one filter is required, so a write cannot hit the whole table by accident");
  const filters = raw.map((f) => {
    if (!f || typeof f !== "object") throw new McpToolError("Each filter must be an object");
    const { column, op, value } = f as Record<string, unknown>;
    if (typeof column !== "string") throw new McpToolError("Each filter needs a 'column'");
    if (!FILTER_OPS.includes(op as FilterOp)) throw new McpToolError(`Unknown filter op '${String(op)}'`);
    return { column, op: op as FilterOp, value };
  });
  checkColumns(table, filters.map((f) => f.column));
  return filters;
}

function readRecord(table: McpTable, value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new McpToolError(`${what} must be an object of column → value`);
  const rec = value as Record<string, unknown>;
  if (Object.keys(rec).length === 0) throw new McpToolError(`${what} is empty`);
  checkColumns(table, Object.keys(rec));
  return rec;
}

async function countMatching(table: McpTable, filters: Filter[]) {
  const db = createAdminClient();
  const { count, error } = await applyFilters(
    db.from(table.name).select("*", { count: "exact", head: true }),
    filters
  );
  if (error) throw new McpToolError(error.message);
  return count ?? 0;
}

export async function runMcpTool(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  const db = createAdminClient();

  switch (name) {
    case "list_tables": {
      const tables = [...(await getMcpTables()).values()];
      const counts = await Promise.all(
        tables.map((t) => db.from(t.name).select("*", { count: "exact", head: true }))
      );
      return {
        result: tables.map((t, i) => ({
          table: t.name,
          access: t.access,
          rows: counts[i].count,
          ...(t.description ? { description: t.description } : {}),
        })),
      };
    }

    case "describe_table": {
      const table = await tableFor(args, false);
      return { table: table.name, result: table };
    }

    case "select_rows": {
      const table = await tableFor(args, false);
      const columns = args.columns ?? [];
      if (!Array.isArray(columns) || columns.some((c) => typeof c !== "string"))
        throw new McpToolError("'columns' must be an array of column names");
      checkColumns(table, columns as string[]);
      const filters = readFilters(table, args, false);
      const limit = int(args, "limit", 50, 1, MAX_SELECT);
      const offset = int(args, "offset", 0, 0, Number.MAX_SAFE_INTEGER);

      let query = applyFilters(
        db.from(table.name).select(columns.length ? (columns as string[]).join(",") : "*", { count: "exact" }),
        filters
      );
      if (args.order_by !== undefined) {
        const orderBy = str(args, "order_by");
        checkColumns(table, [orderBy]);
        query = query.order(orderBy, { ascending: args.ascending !== false });
      }
      const { data, count, error } = await query.range(offset, offset + limit - 1);
      if (error) throw new McpToolError(error.message);
      return {
        table: table.name,
        rowCount: data.length,
        result: { total_matching: count, returned: data.length, offset, rows: data },
      };
    }

    case "insert_rows": {
      const table = await tableFor(args, true);
      if (!Array.isArray(args.rows) || args.rows.length === 0 || args.rows.length > MAX_INSERT)
        throw new McpToolError(`'rows' must be an array of 1 to ${MAX_INSERT} objects`);
      const rows = args.rows.map((r, i) => readRecord(table, r, `rows[${i}]`));
      const automate = wantsAutomation(table, args);
      const { data, error } = await db.from(table.name).insert(rows).select();
      if (error) throw new McpToolError(error.message);
      const automated = automate
        ? await runSaveAutomation(db, table.name, data as Record<string, unknown>[], null)
        : 0;
      return {
        table: table.name,
        rowCount: data.length,
        result: { inserted: data.length, automation_ran_for: automated, rows: data },
      };
    }

    case "update_rows":
    case "delete_rows": {
      const table = await tableFor(args, true);
      const filters = readFilters(table, args, true);
      const values = name === "update_rows" ? readRecord(table, args.values, "'values'") : null;
      const maxRows = int(args, "max_rows", 1, 1, MAX_CHANGE);

      const matching = await countMatching(table, filters);
      if (args.dry_run === true) {
        return { table: table.name, rowCount: 0, result: { dry_run: true, matching } };
      }
      if (matching === 0) return { table: table.name, rowCount: 0, result: { matching: 0, changed: 0 } };
      if (matching > maxRows) {
        throw new McpToolError(
          `${matching} rows match but max_rows is ${maxRows}. Nothing was changed. Narrow the filters, or pass max_rows: ${matching} if all of them are meant.`
        );
      }

      if (values) {
        // Keep updated_at honest, as the app's own saves do, unless the caller set it.
        if (table.columns.some((c) => c.name === "updated_at") && !("updated_at" in values)) {
          values.updated_at = new Date().toISOString();
        }
        const automate = wantsAutomation(table, args);
        // Snapshot the rows before the write, for "on_change" workflows.
        let previous: Map<string, Record<string, unknown>> | null = null;
        if (automate) {
          const { data: before, error: readError } = await applyFilters(
            db.from(table.name).select("*"),
            filters
          ).range(0, maxRows - 1);
          if (readError) throw new McpToolError(readError.message);
          previous = new Map((before as Record<string, unknown>[]).map((r) => [String(r.id), r]));
        }
        const { data, error } = await applyFilters(db.from(table.name).update(values), filters).select();
        if (error) throw new McpToolError(error.message);
        const automated = previous
          ? await runSaveAutomation(db, table.name, data as Record<string, unknown>[], previous)
          : 0;
        return {
          table: table.name,
          rowCount: data.length,
          result: { updated: data.length, automation_ran_for: automated, rows: data },
        };
      }
      const { data, error } = await applyFilters(db.from(table.name).delete(), filters).select();
      if (error) throw new McpToolError(error.message);
      return { table: table.name, rowCount: data.length, result: { deleted: data.length, rows: data } };
    }

    default:
      throw new McpToolError(`Unknown tool '${name}'`);
  }
}
