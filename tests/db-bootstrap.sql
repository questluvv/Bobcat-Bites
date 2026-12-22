-- Disposable PostgreSQL fixture ONLY. Never apply this file to Supabase/live.
\set ON_ERROR_STOP on
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable as
$$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
grant usage on schema auth to anon, authenticated, service_role;
-- Replace external notification transport with a no-network fixture.
create schema net;
create function net.http_post(url text, headers jsonb, body jsonb) returns bigint language sql as $$ select 1::bigint $$;
grant usage on schema net to service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
