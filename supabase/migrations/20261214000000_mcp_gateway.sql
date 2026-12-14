-- MCP gateway: lets an admin's own agent/harness read and change CRM rows over
-- the Model Context Protocol (POST /api/mcp), authenticated by a personal token.
--
-- Tokens are random 256-bit strings shown to the admin once; only their SHA-256
-- hash is stored, so a database read never yields a usable token. A token only
-- works while its owner is still an admin (checked on every call), and can be
-- revoked at any time from Admin > MCP Gateway.
--
-- Every tool call is written to mcp_audit_log by the gateway (service role),
-- including failed and refused ones.

create table if not exists public.mcp_tokens (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  token_hash text not null unique,
  -- First characters of the token, so an admin can tell tokens apart in the UI.
  token_prefix text not null,
  created_by uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

comment on table public.mcp_tokens is
  'Personal access tokens for the admin MCP gateway (/api/mcp). Only SHA-256 hashes are stored.';

create index if not exists mcp_tokens_created_by_idx on public.mcp_tokens (created_by);

create table if not exists public.mcp_audit_log (
  id bigint generated always as identity primary key,
  token_id uuid references public.mcp_tokens(id) on delete set null,
  user_id uuid references public.profiles(id) on delete set null,
  tool text not null,
  table_name text,
  arguments jsonb,
  row_count integer,
  error text,
  created_at timestamptz not null default now()
);

comment on table public.mcp_audit_log is
  'One row per MCP gateway tool call (written with the service role).';

create index if not exists mcp_audit_log_created_at_idx on public.mcp_audit_log (created_at desc);

alter table public.mcp_tokens enable row level security;
alter table public.mcp_audit_log enable row level security;

-- Admins manage tokens from the app; the gateway itself uses the service role.
drop policy if exists mcp_tokens_admin_select on public.mcp_tokens;
create policy mcp_tokens_admin_select
  on public.mcp_tokens for select to authenticated using (is_admin());

drop policy if exists mcp_tokens_admin_insert on public.mcp_tokens;
create policy mcp_tokens_admin_insert
  on public.mcp_tokens for insert to authenticated
  with check (is_admin() and created_by = auth.uid());

drop policy if exists mcp_tokens_admin_update on public.mcp_tokens;
create policy mcp_tokens_admin_update
  on public.mcp_tokens for update to authenticated using (is_admin()) with check (is_admin());

-- The audit log is read-only from the app: no insert/update/delete policies,
-- so only the service role (the gateway) can write it.
drop policy if exists mcp_audit_log_admin_select on public.mcp_audit_log;
create policy mcp_audit_log_admin_select
  on public.mcp_audit_log for select to authenticated using (is_admin());
