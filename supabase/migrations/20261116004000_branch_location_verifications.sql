-- Smartphone Branch GPS Radius Verification audit log and attendance event linkage.
-- 100% idempotent for repeated execution via `supabase db query -f`.

create table if not exists public.branch_location_verifications (
  id uuid primary key default gen_random_uuid(),
  staff_id text not null references public.employees (staff_id) on delete cascade,
  company_id text not null references public.companies (id),
  shop_id text not null references public.shops (shop_id),
  shop_name text not null,
  context text not null check (context in ('check-in', 'check-out', 'visit', 'standalone', 'sms-check')),
  verified boolean not null,
  distance_m integer not null,
  permitted_radius_m integer not null,
  gps_accuracy integer,
  latitude double precision not null check (latitude between -90 and 90),
  longitude double precision not null check (longitude between -180 and 180),
  occurred_at timestamptz not null default now(),
  date date not null
);

create index if not exists branch_location_verifications_company_date_idx
  on public.branch_location_verifications (company_id, date, occurred_at desc);

create index if not exists branch_location_verifications_staff_date_idx
  on public.branch_location_verifications (staff_id, date, occurred_at desc);

alter table public.branch_location_verifications enable row level security;
alter table public.branch_location_verifications force row level security;
revoke all on public.branch_location_verifications from public, anon, authenticated;
grant all on public.branch_location_verifications to service_role;
grant select on public.branch_location_verifications to authenticated;

drop policy if exists hr_read on public.branch_location_verifications;
create policy hr_read on public.branch_location_verifications for select to authenticated
  using (company_id = any ((select app_private.hr_company_ids())::text[]));

alter table public.attendance_events
  add column if not exists branch_shop_id text references public.shops (shop_id);

alter table public.attendance_events
  add column if not exists branch_distance_m integer;
