-- Seed & standardize all 5 Shoprite Ghana (Greater Accra) branches across both
-- Retail and Operations, preserving existing employee assignments (e.g. OPS-0003)
-- and sizing mall geofences to 250 m per branch-level entrance coordinate tolerance.

-- 1. Upgrade existing Accra Mall Shoprite rows in-place so assigned staff keep their shop_id
update public.shops s
set
  shop_name = 'Shoprite Accra Mall',
  town = 'Accra',
  area = 'Tetteh Quarshie',
  address = 'Tetteh Quarshie Avenue, Accra Mall, Accra, Ghana',
  latitude = 5.621654::double precision,
  longitude = -0.173729::double precision,
  geofence_radius = greatest(coalesce(geofence_radius, 150), 250),
  location_source = coalesce(nullif(location_source, ''), 'manual'),
  location_label = 'Shoprite Accra Mall (former Shoprite / Carrefour Accra Mall) · Near Tetteh Quarshie Interchange, Shiashie, Airport Residential Area, Tema Motorway'
where s.shop_id in ('shop-rtl-osm-n493756516', 'shop-operations-shoprite-motorway-a1ffe42c')
  and not exists (
    select 1
    from public.shops ex
    where ex.company_id = s.company_id
      and lower(ex.shop_name) = 'shoprite accra mall'
      and lower(ex.town) = 'accra'
      and lower(ex.area) = 'tetteh quarshie'
      and ex.shop_id <> s.shop_id
  );

-- Retire unassigned blank OSM duplicate for Operations so HR & staff only see one Shoprite Accra Mall
update public.shops s
set status = 'inactive'
where s.shop_id = 'shop-ops-osm-n493756516'
  and exists (
    select 1 from public.shops o
    where o.company_id = 'operations'
      and lower(o.shop_name) = 'shoprite accra mall'
      and o.status = 'active'
      and o.shop_id <> s.shop_id
  )
  and not exists (select 1 from public.employee_shops es where es.shop_id = s.shop_id)
  and not exists (select 1 from public.employees e where e.assigned_shop_id = s.shop_id);

-- 2. Seed all 5 Greater Accra Shoprite branches for both companies (idempotent)
with seed_rows (
  shop_id,
  company_id,
  shop_name,
  town,
  area,
  address,
  latitude,
  longitude,
  geofence_radius,
  location_source,
  location_label,
  status,
  source,
  created_by
) as (
  values
    -- SHOPRITE_ACC_001: Shoprite Accra Mall (fallback insert if neither upgraded row existed)
    (
      'shop-rtl-shoprite-acc-001',
      'retail',
      'Shoprite Accra Mall',
      'Accra',
      'Tetteh Quarshie',
      'Tetteh Quarshie Avenue, Accra Mall, Accra, Ghana',
      5.621654::double precision,
      -0.173729::double precision,
      250,
      'manual',
      'Shoprite Accra Mall (former Shoprite / Carrefour Accra Mall) · Near Tetteh Quarshie Interchange, Shiashie, Airport Residential Area, Tema Motorway',
      'active',
      'Directory verified',
      'System'
    ),
    (
      'shop-ops-shoprite-acc-001',
      'operations',
      'Shoprite Accra Mall',
      'Accra',
      'Tetteh Quarshie',
      'Tetteh Quarshie Avenue, Accra Mall, Accra, Ghana',
      5.621654::double precision,
      -0.173729::double precision,
      250,
      'manual',
      'Shoprite Accra Mall (former Shoprite / Carrefour Accra Mall) · Near Tetteh Quarshie Interchange, Shiashie, Airport Residential Area, Tema Motorway',
      'active',
      'Directory verified',
      'System'
    ),
    -- SHOPRITE_ACC_002: Shoprite Achimota Mall
    (
      'shop-rtl-shoprite-acc-002',
      'retail',
      'Shoprite Achimota Mall',
      'Accra',
      'Achimota',
      'Corner Nsawam and St. Johns Dome Road, Achimota, Accra, Ghana',
      5.638705::double precision,
      -0.241323::double precision,
      250,
      'manual',
      'Shoprite Achimota Mall (former Shoprite) · Near Dome, St. Johns, Mile 7, Achimota Forest',
      'active',
      'Directory verified',
      'System'
    ),
    (
      'shop-ops-shoprite-acc-002',
      'operations',
      'Shoprite Achimota Mall',
      'Accra',
      'Achimota',
      'Corner Nsawam and St. Johns Dome Road, Achimota, Accra, Ghana',
      5.638705::double precision,
      -0.241323::double precision,
      250,
      'manual',
      'Shoprite Achimota Mall (former Shoprite) · Near Dome, St. Johns, Mile 7, Achimota Forest',
      'active',
      'Directory verified',
      'System'
    ),
    -- SHOPRITE_ACC_003: Shoprite Osu GLAHCO
    (
      'shop-rtl-shoprite-acc-003',
      'retail',
      'Shoprite Osu GLAHCO',
      'Accra',
      'Osu',
      'Oxford Street Mall, Osu, Accra, Ghana',
      5.5604777::double precision,
      -0.1821267::double precision,
      250,
      'manual',
      'Shoprite Osu GLAHCO (Oxford Street Mall, former Shoprite) · Near Danquah Circle, Oxford Street, Osu Night Market, Osu 5 Junction',
      'active',
      'Directory verified',
      'System'
    ),
    (
      'shop-ops-shoprite-acc-003',
      'operations',
      'Shoprite Osu GLAHCO',
      'Accra',
      'Osu',
      'Oxford Street Mall, Osu, Accra, Ghana',
      5.5604777::double precision,
      -0.1821267::double precision,
      250,
      'manual',
      'Shoprite Osu GLAHCO (Oxford Street Mall, former Shoprite) · Near Danquah Circle, Oxford Street, Osu Night Market, Osu 5 Junction',
      'active',
      'Directory verified',
      'System'
    ),
    -- SHOPRITE_ACC_004: Shoprite West Hills Mall
    (
      'shop-rtl-shoprite-acc-004',
      'retail',
      'Shoprite West Hills Mall',
      'Accra',
      'Weija',
      'West Hills Mall, Accra-Cape Coast Road, Weija, Accra, Ghana',
      5.5452204::double precision,
      -0.34371883::double precision,
      250,
      'manual',
      'Shoprite West Hills Mall (former Shoprite) · Near Weija Junction, New Weija, Kasoa Road, Weija-Gbawe',
      'active',
      'Directory verified',
      'System'
    ),
    (
      'shop-ops-shoprite-acc-004',
      'operations',
      'Shoprite West Hills Mall',
      'Accra',
      'Weija',
      'West Hills Mall, Accra-Cape Coast Road, Weija, Accra, Ghana',
      5.5452204::double precision,
      -0.34371883::double precision,
      250,
      'manual',
      'Shoprite West Hills Mall (former Shoprite) · Near Weija Junction, New Weija, Kasoa Road, Weija-Gbawe',
      'active',
      'Directory verified',
      'System'
    ),
    -- SHOPRITE_ACC_005: Shoprite Junction Mall
    (
      'shop-rtl-shoprite-acc-005',
      'retail',
      'Shoprite Junction Mall',
      'Nungua',
      'Nungua',
      'The Junction Mall, Nungua Police Barrier, Nungua, Greater Accra, Ghana',
      5.613512::double precision,
      -0.072095::double precision,
      250,
      'manual',
      'Shoprite Junction Mall (former Shoprite) · Near Nungua Police Barrier, Nungua Market, Sakumono, Tema Beach Road',
      'active',
      'Directory verified',
      'System'
    ),
    (
      'shop-ops-shoprite-acc-005',
      'operations',
      'Shoprite Junction Mall',
      'Nungua',
      'Nungua',
      'The Junction Mall, Nungua Police Barrier, Nungua, Greater Accra, Ghana',
      5.613512::double precision,
      -0.072095::double precision,
      250,
      'manual',
      'Shoprite Junction Mall (former Shoprite) · Near Nungua Police Barrier, Nungua Market, Sakumono, Tema Beach Road',
      'active',
      'Directory verified',
      'System'
    )
)
insert into public.shops (
  shop_id,
  company_id,
  shop_name,
  town,
  area,
  address,
  latitude,
  longitude,
  geofence_radius,
  location_source,
  location_label,
  status,
  source,
  created_by
)
select
  s.shop_id,
  s.company_id,
  s.shop_name,
  s.town,
  s.area,
  s.address,
  s.latitude,
  s.longitude,
  s.geofence_radius,
  s.location_source,
  s.location_label,
  s.status,
  s.source,
  s.created_by
from seed_rows s
where not exists (
  select 1
  from public.shops ex
  where ex.company_id = s.company_id
    and lower(ex.shop_name) = lower(s.shop_name)
    and lower(ex.town) = lower(s.town)
    and lower(ex.area) = lower(s.area)
    and ex.shop_id <> s.shop_id
)
on conflict (shop_id) do update
set
  shop_name = excluded.shop_name,
  town = excluded.town,
  area = excluded.area,
  address = excluded.address,
  latitude = coalesce(public.shops.latitude, excluded.latitude),
  longitude = coalesce(public.shops.longitude, excluded.longitude),
  geofence_radius = greatest(coalesce(public.shops.geofence_radius, 150), excluded.geofence_radius),
  location_label = excluded.location_label;
