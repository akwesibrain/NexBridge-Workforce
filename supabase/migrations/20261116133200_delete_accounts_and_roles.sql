-- Allow HR to delete HR accounts, Employee accounts, HR roles, and Employee job roles cleanly,
-- while preserving append-only audit and correction history logs.

-- 1. Decouple append-only attendance_correction_history FK from employees so deleting an employee
--    preserves immutable correction history without hitting correction_history_append_only trigger.
alter table public.attendance_correction_history
  drop constraint if exists attendance_correction_history_employee_id_fkey;

-- 2. Allow hr_invites.invited_by_id and accepted_user_id to become null when an HR account is deleted.
alter table public.hr_invites
  alter column invited_by_id drop not null;

alter table public.hr_invites
  drop constraint if exists hr_invites_invited_by_id_fkey;

alter table public.hr_invites
  add constraint hr_invites_invited_by_id_fkey
  foreign key (invited_by_id) references public.hr_users (id) on delete set null;

do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'hr_invites' and column_name = 'accepted_user_id'
  ) then
    alter table public.hr_invites drop constraint if exists hr_invites_accepted_user_id_fkey;
    alter table public.hr_invites
      add constraint hr_invites_accepted_user_id_fkey
      foreign key (accepted_user_id) references auth.users (id) on delete set null;
  end if;
end $$;

-- 3. HR roles table (system 'hr-manager' + custom roles HR can create, assign, and delete)
create table if not exists public.hr_roles (
  id text primary key,
  label text not null,
  description text not null default '',
  grants jsonb not null default '{}'::jsonb,
  is_system boolean not null default false,
  created_by text,
  created_at timestamptz not null default now()
);

alter table public.hr_roles enable row level security;

drop policy if exists "hr_roles_read_active_hr" on public.hr_roles;
create policy "hr_roles_read_active_hr"
  on public.hr_roles
  for select
  to authenticated
  using (exists (select 1 from public.hr_users u where u.id = auth.uid() and u.status = 'active'));

insert into public.hr_roles (id, label, description, is_system, created_by)
values
  ('hr-manager', 'HR Manager', 'Full access to all modules, settings, and companies.', true, 'System'),
  ('hr-officer', 'HR Officer', 'Day-to-day attendance, employees, shops, and field monitoring.', false, 'System'),
  ('field-coordinator', 'Field Coordinator', 'Field staff monitoring, live tracker, and shop assignments.', false, 'System')
on conflict (id) do nothing;

-- 4. Seed default deletable employee job roles in settings_general if not yet present
insert into public.settings_general (key, value, updated_by)
values (
  'job_roles',
  '["Sales Representative", "Merchandiser", "Supervisor", "Warehouse Worker", "Driver", "Office Staff"]'::jsonb,
  'System'
)
on conflict (key) do nothing;

-- 5. Atomic RPC to delete an HR portal account safely (never self, never the last active HR user)
create or replace function public.delete_hr_user(p_actor uuid, p_target uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_active integer;
  v_target public.hr_users;
begin
  if p_actor = p_target then
    raise exception 'You cannot delete your own HR account.' using errcode = 'P0001';
  end if;

  -- Lock active HR rows to prevent concurrent removal of the last active HR user
  perform 1 from public.hr_users where status = 'active' for update;

  if not exists (select 1 from public.hr_users where id = p_actor and status = 'active') then
    raise exception 'Your HR access is no longer active.' using errcode = 'P0001';
  end if;

  select * into v_target from public.hr_users where id = p_target for update;
  if not found then
    raise exception 'HR account not found.' using errcode = 'P0002';
  end if;

  if v_target.status = 'active' then
    select count(*) into v_active from public.hr_users where status = 'active';
    if v_active <= 1 then
      raise exception 'At least one active HR account must remain.' using errcode = 'P0001';
    end if;
  end if;

  update public.hr_invites set invited_by_id = null where invited_by_id = p_target;
  delete from public.setup_links where hr_user_id = p_target;
  delete from public.hr_users where id = p_target;

  return jsonb_build_object(
    'id', v_target.id,
    'name', v_target.name,
    'email', v_target.email,
    'role_id', v_target.role_id,
    'status', v_target.status
  );
end;
$$;

-- 6. Atomic RPC to delete an HR role (system 'hr-manager' cannot be deleted; assigned HR users reassign to 'hr-manager')
create or replace function public.delete_hr_role(p_actor uuid, p_role_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role public.hr_roles;
  v_reassigned integer := 0;
begin
  if not exists (select 1 from public.hr_users where id = p_actor and status = 'active') then
    raise exception 'Your HR access is no longer active.' using errcode = 'P0001';
  end if;

  select * into v_role from public.hr_roles where id = p_role_id for update;
  if not found then
    raise exception 'Role not found.' using errcode = 'P0002';
  end if;

  if v_role.is_system or v_role.id = 'hr-manager' then
    raise exception 'The built-in HR Manager system role cannot be deleted.' using errcode = 'P0001';
  end if;

  update public.hr_users
  set role_id = 'hr-manager'
  where role_id = p_role_id;
  get diagnostics v_reassigned = row_count;

  delete from public.hr_roles where id = p_role_id;

  return jsonb_build_object(
    'id', v_role.id,
    'label', v_role.label,
    'reassignedUsers', v_reassigned
  );
end;
$$;

-- 7. Atomic RPC to delete an Employee account and its operational child rows cleanly
create or replace function public.delete_employee_account(p_staff_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_emp public.employees;
begin
  select * into v_emp from public.employees where staff_id = p_staff_id for update;
  if not found then
    raise exception 'Employee not found.' using errcode = 'P0002';
  end if;

  delete from public.verification_tokens
  where event_id in (select event_id from public.verification_events where employee_id = p_staff_id);

  delete from public.verification_events where employee_id = p_staff_id;
  delete from public.verification_schedule where employee_id = p_staff_id;
  delete from public.outlet_visits where staff_id = p_staff_id;
  delete from public.location_points where staff_id = p_staff_id;
  delete from public.tracking_flags where staff_id = p_staff_id;
  delete from public.tracking_latest where staff_id = p_staff_id;
  delete from public.tracking_sessions where staff_id = p_staff_id;
  delete from public.tracking_day_summaries where staff_id = p_staff_id;
  delete from public.branch_location_verifications where staff_id = p_staff_id;
  delete from public.shop_location_proposals where staff_id = p_staff_id;
  delete from public.visit_face_attempts where staff_id = p_staff_id;
  delete from public.face_attempts where employee_id = p_staff_id;
  delete from public.face_templates where employee_id = p_staff_id;
  delete from public.setup_links where staff_id = p_staff_id;
  delete from public.employee_shop_changes where staff_id = p_staff_id;
  delete from public.employee_shops where staff_id = p_staff_id;
  delete from public.shop_assignments where employee_id = p_staff_id;
  delete from public.attendance_corrections where employee_id = p_staff_id;
  delete from public.attendance_events where employee_id = p_staff_id;
  delete from public.leave_records where employee_id = p_staff_id;
  delete from public.monitoring_alert_reviews where exception_id like (p_staff_id || ':%');
  delete from public.employees where staff_id = p_staff_id;

  return jsonb_build_object(
    'staffId', v_emp.staff_id,
    'fullName', v_emp.full_name,
    'companyId', v_emp.company_id,
    'position', v_emp.position,
    'facePhotoPath', v_emp.face_photo_path
  );
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.delete_hr_user(uuid, uuid)',
    'public.delete_hr_role(uuid, text)',
    'public.delete_employee_account(text)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
