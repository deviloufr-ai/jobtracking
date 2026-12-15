-- 018 — Personal API keys for external agents (api/agent.js)
--
-- A key is `sjt_<scope>_<32 random bytes base64url>`. Only its sha256 is stored; the
-- plaintext is returned ONCE by agent_key_create. The table has RLS on and NO policy:
-- api/agent.js reads it with the service role, the app only goes through the three
-- security-definer RPCs below, each scoped on auth.uid(). key_hash never leaves the DB
-- (agent_key_list returns the non-sensitive columns only).
--
-- Additive + idempotent.

create extension if not exists pgcrypto with schema extensions;

create table if not exists public.agent_api_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name varchar(100) not null,
  key_hash text not null unique,
  scope varchar(20) not null check (scope in ('read', 'apply')),
  created_at timestamptz default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists idx_agent_api_keys_user on public.agent_api_keys(user_id);
alter table public.agent_api_keys enable row level security;

create or replace function public.agent_key_create(p_name text, p_scope text)
returns table (id uuid, key text)
language plpgsql security definer set search_path = public, extensions
as $$
declare
  v_key text;
  v_id uuid;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  if p_scope not in ('read', 'apply') then raise exception 'invalid scope'; end if;
  if coalesce(length(trim(p_name)), 0) = 0 or length(p_name) > 100 then raise exception 'invalid name'; end if;
  v_key := 'sjt_' || p_scope || '_' || rtrim(translate(encode(gen_random_bytes(32), 'base64'), '+/', '-_'), '=');
  insert into public.agent_api_keys (user_id, name, key_hash, scope)
  values (auth.uid(), trim(p_name), encode(sha256(convert_to(v_key, 'UTF8')), 'hex'), p_scope)
  returning agent_api_keys.id into v_id;
  return query select v_id, v_key;
end $$;

create or replace function public.agent_key_revoke(p_id uuid)
returns void
language sql security definer set search_path = public
as $$
  update public.agent_api_keys set revoked_at = now()
  where id = p_id and user_id = auth.uid() and revoked_at is null;
$$;

create or replace function public.agent_key_list()
returns table (id uuid, name varchar, scope varchar, created_at timestamptz, last_used_at timestamptz)
language sql stable security definer set search_path = public
as $$
  select id, name, scope, created_at, last_used_at from public.agent_api_keys
  where user_id = auth.uid() and revoked_at is null
  order by created_at desc;
$$;

revoke all on function public.agent_key_create(text, text) from public, anon;
revoke all on function public.agent_key_revoke(uuid) from public, anon;
revoke all on function public.agent_key_list() from public, anon;
grant execute on function public.agent_key_create(text, text) to authenticated;
grant execute on function public.agent_key_revoke(uuid) to authenticated;
grant execute on function public.agent_key_list() to authenticated;
