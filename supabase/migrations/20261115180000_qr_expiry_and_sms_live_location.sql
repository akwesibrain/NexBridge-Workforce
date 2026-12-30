-- Configurable workplace QR display expiry, configurable daily SMS checks (1..10),
-- and real-time live location coordinates on SMS verification events.
-- 100% idempotent for repeated execution via `supabase db query -f`.

alter table public.workplace_displays add column if not exists expires_at timestamptz;

alter table public.verification_events
  add column if not exists latitude double precision,
  add column if not exists longitude double precision;

alter table public.verification_schedule
  drop constraint if exists verification_schedule_verification_number_check;
alter table public.verification_schedule
  add constraint verification_schedule_verification_number_check
  check (verification_number between 1 and 10);

alter table public.verification_events
  drop constraint if exists verification_events_verification_number_check;
alter table public.verification_events
  add constraint verification_events_verification_number_check
  check (verification_number between 1 and 10);

insert into public.settings_general (key, value, updated_by)
values ('display_qr', '{"codeStepSeconds": 30, "passMinutes": 10}'::jsonb, 'System default')
on conflict (key) do nothing;

update public.settings_general
   set value = jsonb_set(value, '{checksPerDay}', '3'::jsonb, true)
 where key = 'monitoring'
   and not (value ? 'checksPerDay');
