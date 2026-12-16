-- Lock the public schema away from Supabase's Data API (PostgREST).
--
-- Stomp Lab never talks to Supabase from the browser: every query runs on the
-- server through DATABASE_URL (src/lib/pg-pool.ts), as the role that owns these
-- tables. A table's owner is not bound by row-level security (we do not FORCE
-- it), and Supabase's postgres role also has BYPASSRLS, so the app keeps full
-- access. What this closes is the public REST API, where the anon key (which
-- ships in every Supabase project URL) could read, change and delete rows,
-- including "account".password hashes, session tokens and customer emails.
--
-- 1. RLS on every table in public, with no policies: anon and authenticated
--    see zero rows and can change nothing.
-- 2. Revoke the API roles' table and sequence grants, now and for tables made
--    later, so a future table without RLS is still not reachable.
--
-- Runs on PGLite too (preview and tests): it has no anon role, so step 2 skips.

do $$
declare
  t record;
begin
  for t in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
  loop
    execute format('alter table public.%I enable row level security', t.relname);
  end loop;

  if exists (select 1 from pg_roles where rolname = 'anon')
     and exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on all tables in schema public from anon, authenticated';
    execute 'revoke all on all sequences in schema public from anon, authenticated';
    execute 'alter default privileges in schema public revoke all on tables from anon, authenticated';
    execute 'alter default privileges in schema public revoke all on sequences from anon, authenticated';
  end if;
end
$$;
