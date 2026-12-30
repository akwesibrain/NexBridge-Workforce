-- Universal workplace QR displays: every active HR user with at least one
-- authorised company can read shared workplace displays (both in Settings and
-- when resolving workplace display names in Attendance Records).

grant select on public.workplace_displays to authenticated;

drop policy if exists hr_read on public.workplace_displays;

create policy hr_read on public.workplace_displays for select to authenticated
  using (
    (select app_private.hr_has_all_companies())
    or cardinality((select app_private.hr_company_ids())) > 0
  );
