-- Fixes for scheduled jobs and SMS verification scheduling:
-- 1. Adds app_private.set_jobs_secret(p_secret text) (SECURITY DEFINER, owner-only)
--    so provisioning or rotating 'jobs_secret' in vault.secrets is one idempotent call.
-- 2. Updates app_private.call_job(p_path text) to emit a PostgreSQL WARNING when
--    'jobs_secret' is missing in vault.secrets instead of failing completely silently.
-- 3. Updates cron 'generate-verification-schedule' from once-daily '30 4 * * *' to
--    hourly across Accra UTC work hours ('30 4-17 * * *') so mid-day shop assignments
--    or SMS activation are picked up automatically alongside check-in scheduling.

create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create or replace function app_private.set_jobs_secret(p_secret text) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_clean text := btrim(coalesce(p_secret, ''));
begin
  if v_clean = '' then
    raise exception 'jobs_secret cannot be empty';
  end if;

  select id into v_id
    from vault.secrets
   where name = 'jobs_secret'
   limit 1;

  if v_id is not null then
    perform vault.update_secret(v_id, v_clean, 'jobs_secret');
  else
    perform vault.create_secret(v_clean, 'jobs_secret');
  end if;
end;
$$;

revoke all on function app_private.set_jobs_secret(text) from public, anon, authenticated, service_role;

create or replace function app_private.call_job(p_path text) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_secret text;
begin
  select decrypted_secret into v_secret
    from vault.decrypted_secrets
   where name = 'jobs_secret'
   limit 1;

  if v_secret is null or btrim(v_secret) = '' then
    raise warning 'app_private.call_job: jobs_secret missing in vault.secrets';
    return;
  end if;

  perform net.http_post(
    url := 'https://aiiglvsvrbtahihttwge.supabase.co/functions/v1/api/jobs/' || p_path,
    headers := jsonb_build_object('content-type', 'application/json', 'x-job-secret', v_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
end;
$$;

revoke all on function app_private.call_job(text) from public, anon, authenticated, service_role;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'generate-verification-schedule') then
    perform cron.unschedule('generate-verification-schedule');
  end if;
end;
$$;

select cron.schedule(
  'generate-verification-schedule',
  '30 4-17 * * *',
  $$select app_private.call_job('generate-schedule')$$
);
