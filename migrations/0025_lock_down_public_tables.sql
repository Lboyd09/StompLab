-- Lock the public schema away from Supabase's Data API (PostgREST).
--
-- Stomp Lab never talks to Supabase from the browser: every query runs on the
-- server through DATABASE_URL (src/lib/pg-pool.ts), as the role that owns these
-- tables. A table's owner is not bound by row-level security (we do not FORCE
-- it), and Supabase's postgres role also has BYPASSRLS, so the app keeps full
-- access. What this closes is the public REST API, where the anon key could
-- read, change and delete rows, including "account".password hashes, session
-- tokens and customer emails.
--
-- 1. RLS on every table in public that lacks it, with no policies: anon and
--    authenticated see zero rows and can change nothing.
-- 2. Revoke the API roles' grants on tables, views and sequences, and their
--    default privileges, so a table added later is not reachable either.
--
-- Idempotent and lock-free once applied (it only touches what is still open).
-- On Postgres the server also runs this at startup from src/lib/schema-ensure.ts,
-- so it applies without a manual `npm run db:migrate`, and any new table gets
-- RLS on the next cold start. PGLite has no anon role, so step 2 skips there.

do $$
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
$$
;
