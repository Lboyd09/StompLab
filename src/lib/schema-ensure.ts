import type { Sql } from "./db";

/**
 * The security migrations (0014 to 0021), plus the setlist and download tables
 * (0022, 0023), pending invites (0024) and the Data API lockdown (0025), as
 * idempotent single statements. The migration files are the source of truth;
 * this list runs the same DDL once per process so a host that never ran
 * `npm run db:migrate` still has the columns the quota, webhook and feedback
 * code reads, and its tables closed to Supabase's API. Keep it in step with
 * those files.
 */
export const SECURITY_SCHEMA_STATEMENTS: string[] = [
  `alter table feedback add column if not exists approved_at timestamptz`,
  `alter table feedback add column if not exists rejected_at timestamptz`,
  `alter table build_events add column if not exists status text not null default 'confirmed'`,
  `create index if not exists build_events_status_idx on build_events (user_id, status, created_at)`,
  `create table if not exists polar_webhook_events (
     webhook_id text primary key,
     event_type text not null default '',
     received_at timestamptz not null default now()
   )`,
  `alter table entitlements add column if not exists polar_event_at timestamptz`,
  `create table if not exists rate_limit_hits (
     id bigserial primary key,
     bucket text not null,
     created_at timestamptz not null default now()
   )`,
  `create index if not exists rate_limit_hits_bucket_idx on rate_limit_hits (bucket, created_at)`,
  `alter table rig_cache add column if not exists bpm integer`,
  `create table if not exists shared_presets (
     share_id text primary key,
     user_id text not null,
     preset jsonb not null,
     song text,
     artist text,
     stomp_model text,
     created_at timestamptz not null default now()
   )`,
  `create index if not exists shared_presets_user_idx on shared_presets (user_id, created_at)`,
  `alter table feedback add column if not exists context jsonb`,
  `create table if not exists user_setlists (
     user_id text primary key,
     setlists jsonb not null default '[]'::jsonb,
     updated_at timestamptz not null default now()
   )`,
  `create table if not exists download_events (
     id bigserial primary key,
     user_id text not null default '',
     kind text not null default 'download',
     created_at timestamptz not null default now()
   )`,
  `create index if not exists download_events_created_idx on download_events (created_at)`,
  `create index if not exists download_events_user_idx on download_events (user_id, created_at)`,
  `create table if not exists referral_pending (
     user_id text primary key,
     code text not null,
     created_at timestamptz not null default now()
   )`,
  `update entitlements e
   set user_id = m.id, updated_at = now()
   from (
     select lower(u.email) as em, min(u.id) as id
     from "user" u
     group by lower(u.email)
     having count(*) = 1
   ) m
   where lower(e.email) = m.em
     and e.email <> ''
     and not exists (select 1 from "user" x where x.id = e.user_id)
     and not exists (select 1 from entitlements o where o.user_id = m.id)
     and (
       select count(*) from entitlements e2
       where lower(e2.email) = m.em
         and not exists (select 1 from "user" x2 where x2.id = e2.user_id)
     ) = 1`,
  // 0025: RLS on every public table and no Data API (anon/authenticated) access.
  // Re-runs only touch what is still open, so a cold start takes no table locks.
  `do $$
  declare
    t record;
    api_roles oid[];
  begin
    -- RLS on every table in public that does not have it yet. Already-locked
    -- tables are skipped, so a re-run takes no table locks.
    for t in
      select c.relname
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relkind in ('r', 'p')
        and not c.relrowsecurity
    loop
      begin
        execute format('alter table public.%I enable row level security', t.relname);
      exception when insufficient_privilege then
        raise warning 'lockdown: not the owner of public.%, RLS left off', t.relname;
      end;
    end loop;

    -- Supabase's API roles. PGLite has neither, so this part is skipped there.
    select array_agg(oid) into api_roles
    from pg_roles
    where rolname in ('anon', 'authenticated');
    if coalesce(array_length(api_roles, 1), 0) < 2 then
      return;
    end if;

    -- Take back the API roles' grants on every table, view and sequence here.
    for t in
      select distinct c.relname, c.relkind
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      cross join lateral aclexplode(c.relacl) a
      where n.nspname = 'public'
        and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
        and a.grantee = any (api_roles)
    loop
      begin
        execute format(
          'revoke all on %s public.%I from anon, authenticated',
          case when t.relkind = 'S' then 'sequence' else 'table' end,
          t.relname
        );
      exception when insufficient_privilege then
        raise warning 'lockdown: cannot revoke API access on public.%', t.relname;
      end;
    end loop;

    if exists (
      select 1
      from pg_default_acl d
      join pg_namespace n on n.oid = d.defaclnamespace
      cross join lateral aclexplode(d.defaclacl) a
      where n.nspname = 'public'
        and d.defaclrole = (select oid from pg_roles where rolname = current_user)
        and d.defaclobjtype in ('r', 'S')
        and a.grantee = any (api_roles)
    ) then
      execute 'alter default privileges in schema public revoke all on tables from anon, authenticated';
      execute 'alter default privileges in schema public revoke all on sequences from anon, authenticated';
    end if;
  end
  $$`,
];

const g = globalThis as typeof globalThis & { __stompSecuritySchema__?: Promise<void> };

export function ensureSecuritySchema(sql: Sql): Promise<void> {
  g.__stompSecuritySchema__ ??= (async () => {
    for (const statement of SECURITY_SCHEMA_STATEMENTS) {
      try {
        await sql.query(statement);
      } catch (err) {
        console.error("[db] schema ensure step failed", err instanceof Error ? err.message : err);
      }
    }
  })();
  return g.__stompSecuritySchema__;
}
