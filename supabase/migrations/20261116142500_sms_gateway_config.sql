-- Server-only SMS gateway override table so HR can configure or rotate SMS provider,
-- API key, and Sender ID directly from Settings -> Field Staff Monitoring without CLI access.

create table if not exists app_private.sms_gateway_config (
  id integer primary key default 1 check (id = 1),
  provider text check (provider in ('txtconnect', 'arkesel', 'mnotify', 'log', 'none')),
  api_key text,
  sender_id text,
  updated_by text,
  updated_at timestamptz not null default now()
);

revoke all on table app_private.sms_gateway_config from public, anon, authenticated;
grant all on table app_private.sms_gateway_config to service_role;

create or replace function public.get_sms_gateway_config()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row app_private.sms_gateway_config;
begin
  select * into v_row from app_private.sms_gateway_config where id = 1;
  if not found then
    return null;
  end if;
  return jsonb_build_object(
    'provider', v_row.provider,
    'apiKey', v_row.api_key,
    'senderId', v_row.sender_id,
    'updatedBy', v_row.updated_by,
    'updatedAt', v_row.updated_at
  );
end;
$$;

create or replace function public.save_sms_gateway_config(
  p_provider text,
  p_api_key text,
  p_sender_id text,
  p_keep_existing_key boolean,
  p_updated_by text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing app_private.sms_gateway_config;
  v_final_key text;
begin
  select * into v_existing from app_private.sms_gateway_config where id = 1 for update;
  if p_keep_existing_key and found then
    v_final_key := v_existing.api_key;
  else
    v_final_key := nullif(btrim(coalesce(p_api_key, '')), '');
  end if;

  insert into app_private.sms_gateway_config (id, provider, api_key, sender_id, updated_by, updated_at)
  values (
    1,
    nullif(btrim(coalesce(p_provider, '')), ''),
    v_final_key,
    nullif(btrim(coalesce(p_sender_id, '')), ''),
    p_updated_by,
    now()
  )
  on conflict (id) do update
    set provider = excluded.provider,
        api_key = excluded.api_key,
        sender_id = excluded.sender_id,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at;

  return jsonb_build_object(
    'provider', nullif(btrim(coalesce(p_provider, '')), ''),
    'hasApiKey', v_final_key is not null,
    'senderId', nullif(btrim(coalesce(p_sender_id, '')), ''),
    'updatedBy', p_updated_by,
    'updatedAt', now()
  );
end;
$$;

revoke all on function public.get_sms_gateway_config() from public, anon, authenticated;
grant execute on function public.get_sms_gateway_config() to service_role;

revoke all on function public.save_sms_gateway_config(text, text, text, boolean, text) from public, anon, authenticated;
grant execute on function public.save_sms_gateway_config(text, text, text, boolean, text) to service_role;
