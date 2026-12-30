-- Trails are now kept 30 days so HR can replay a day's route on the map,
-- then deleted. (Before this, points were deleted the moment a day was
-- summarised, and a 48-hour sweep caught the rest.)
--  1. save_session_summary keeps the points: summarised_at now means
--     "summary saved", not "points deleted". Its once-only lock and
--     count-match guard are unchanged.
--  2. The sweep deletes points for days older than 30 (Accra) days — the
--     number also lives in TRAIL_RETENTION_DAYS in _shared/rules/tracking.js.
--     trail_expired still means "trail removed before it was summarised",
--     which the daily report shows as "unavailable".
--  3. Day-scoped per-staff reads now cover up to 30 days of points, so they
--     get their own index.

create or replace function public.save_session_summary(p_session uuid, p_summary jsonb, p_points integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_session public.tracking_sessions;
  v_count integer;
  v_row public.tracking_day_summaries;
begin
  select * into v_session from public.tracking_sessions where id = p_session for update;
  if not found or v_session.summarised_at is not null or v_session.trail_expired then
    return false;
  end if;
  select count(*)::integer into v_count from public.location_points where session_id = p_session;
  if v_count <> p_points then
    return false;
  end if;

  v_row := jsonb_populate_record(null::public.tracking_day_summaries, p_summary);
  insert into public.tracking_day_summaries (
    staff_id, company_id, date, clock_in, clock_out, tracked_minutes, points, first_at, last_at,
    covered_minutes, coverage, signal_lost, longest_gap_minutes, distance_m, shop_stays, mock_points, speed_points
  ) values (
    v_session.staff_id, v_session.company_id, v_session.date, v_session.clock_in_at, v_session.clock_out_at,
    v_row.tracked_minutes, v_row.points, v_row.first_at, v_row.last_at, v_row.covered_minutes, v_row.coverage,
    v_row.signal_lost, v_row.longest_gap_minutes, v_row.distance_m, coalesce(v_row.shop_stays, '{}'::jsonb),
    coalesce(v_row.mock_points, 0), coalesce(v_row.speed_points, 0)
  )
  on conflict (staff_id, date) do update set
    clock_in = excluded.clock_in, clock_out = excluded.clock_out, tracked_minutes = excluded.tracked_minutes,
    points = excluded.points, first_at = excluded.first_at, last_at = excluded.last_at,
    covered_minutes = excluded.covered_minutes, coverage = excluded.coverage, signal_lost = excluded.signal_lost,
    longest_gap_minutes = excluded.longest_gap_minutes, distance_m = excluded.distance_m,
    shop_stays = excluded.shop_stays, mock_points = excluded.mock_points, speed_points = excluded.speed_points;

  -- The trail is kept for replay; the sweep deletes it after the retention window.
  update public.tracking_sessions set summarised_at = now() where id = p_session;
  return true;
end;
$$;

-- No trail outlives the 30-day retention window. A trail removed before it
-- was summarised is marked, so its day reads "unavailable" rather than
-- "no location received".
create or replace function app_private.sweep_tracking() returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cutoff date := (now() at time zone 'Africa/Accra')::date - 30;
  v_deleted integer;
begin
  update public.tracking_sessions s
     set trail_expired = true
   where s.summarised_at is null
     and s.trail_expired = false
     and s.date < v_cutoff
     and exists (select 1 from public.location_points p where p.session_id = s.id);
  delete from public.location_points where date < v_cutoff;
  get diagnostics v_deleted = row_count;
  delete from public.tracking_latest where date < (now() at time zone 'Africa/Accra')::date;
  return v_deleted;
end;
$$;

revoke all on function app_private.sweep_tracking() from public;

create index if not exists location_points_staff_date_idx on public.location_points (staff_id, date, recorded_at);
