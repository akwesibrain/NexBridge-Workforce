-- Disambiguate blank-town chain shops, add missing major China Mall & Accra/Spintex
-- branches for both companies, and size large mall geofences to 250 m.

-- 1. Label OSM China Mall Amasaman & EU Chinatown Weija rows so HR & staff can tell branches apart
update public.shops
set
  town = 'Amasaman',
  area = 'Accra-Nsawam Road',
  address = coalesce(nullif(address, ''), 'Accra-Nsawam Road, Amasaman'),
  geofence_radius = greatest(coalesce(geofence_radius, 150), 250)
where shop_id in ('shop-rtl-osm-n9602395868', 'shop-ops-osm-n9602395868');

update public.shops
set
  town = 'Accra',
  area = 'Weija / Mallam',
  address = coalesce(nullif(address, ''), 'Mallam-Kasoa Highway, Weija'),
  geofence_radius = greatest(coalesce(geofence_radius, 150), 250)
where shop_id in ('shop-rtl-osm-n10855599202', 'shop-ops-osm-n10855599202');

-- 2. Give large shopping malls & hypermarkets a 250 m building-footprint geofence
update public.shops
set geofence_radius = 250
where coalesce(geofence_radius, 150) < 250
  and (
    shop_name ilike '%china mall%'
    or shop_name ilike '%accra mall%'
    or shop_name ilike '%west hills mall%'
    or shop_name ilike '%junction mall%'
    or shop_name ilike '%palace%'
    or shop_name ilike '%marina mall%'
    or shop_name ilike '%kumasi city mall%'
    or shop_name ilike '%achimota%mall%'
    or shop_name ilike '%international mall%'
  );

-- 3. Seed missing China Mall & Spintex/Accra branches for BOTH Retail and Operations (idempotent)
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
    (
      'shop-rtl-china-mall-spintex',
      'retail',
      'China Mall Spintex',
      'Accra',
      'Spintex Road',
      '35 Spintex Road, Accra, Ghana',
      5.639480::double precision,
      -0.124400::double precision,
      250,
      'manual',
      'China Mall Spintex, 35 Spintex Road, Accra, Ghana',
      'active',
      'Directory verified',
      'System'
    ),
    (
      'shop-ops-china-mall-spintex',
      'operations',
      'China Mall Spintex',
      'Accra',
      'Spintex Road',
      '35 Spintex Road, Accra, Ghana',
      5.639480::double precision,
      -0.124400::double precision,
      250,
      'manual',
      'China Mall Spintex, 35 Spintex Road, Accra, Ghana',
      'active',
      'Directory verified',
      'System'
    ),
    (
      'shop-ops-china-mall-ashaiman',
      'operations',
      'China Mall',
      'Ashaiman',
      'Ashaiman Main Station',
      'Ashaiman Main Station, Ashaiman',
      5.685085::double precision,
      -0.024353::double precision,
      250,
      'manual',
      'China Mall Ashaiman Main Station',
      'active',
      'Directory verified',
      'System'
    ),
    (
      'shop-rtl-china-mall-east-legon',
      'retail',
      'China Mall East Legon',
      'Accra',
      'East Legon / Adjiringanor',
      'East Legon - Ashaley Botwe Road, Accra',
      5.667500::double precision,
      -0.141900::double precision,
      250,
      'manual',
      'China Mall East Legon, Accra',
      'active',
      'Directory verified',
      'System'
    ),
    (
      'shop-ops-china-mall-east-legon',
      'operations',
      'China Mall East Legon',
      'Accra',
      'East Legon / Adjiringanor',
      'East Legon - Ashaley Botwe Road, Accra',
      5.667500::double precision,
      -0.141900::double precision,
      250,
      'manual',
      'China Mall East Legon, Accra',
      'active',
      'Directory verified',
      'System'
    ),
    (
      'shop-rtl-china-mall-tema',
      'retail',
      'China Mall Tema',
      'Tema',
      'Heavy Industrial Area',
      'Tema Motorway Roundabout / Industrial Area, Tema',
      5.654200::double precision,
      -0.008900::double precision,
      250,
      'manual',
      'China Mall Tema',
      'active',
      'Directory verified',
      'System'
    ),
    (
      'shop-ops-china-mall-tema',
      'operations',
      'China Mall Tema',
      'Tema',
      'Heavy Industrial Area',
      'Tema Motorway Roundabout / Industrial Area, Tema',
      5.654200::double precision,
      -0.008900::double precision,
      250,
      'manual',
      'China Mall Tema',
      'active',
      'Directory verified',
      'System'
    ),
    (
      'shop-rtl-china-mall-kasoa',
      'retail',
      'China Mall Kasoa',
      'Kasoa',
      'Winneba Highway',
      'Kasoa - Winneba Highway, Kasoa',
      5.534900::double precision,
      -0.416800::double precision,
      250,
      'manual',
      'China Mall Kasoa',
      'active',
      'Directory verified',
      'System'
    ),
    (
      'shop-ops-china-mall-kasoa',
      'operations',
      'China Mall Kasoa',
      'Kasoa',
      'Winneba Highway',
      'Kasoa - Winneba Highway, Kasoa',
      5.534900::double precision,
      -0.416800::double precision,
      250,
      'manual',
      'China Mall Kasoa',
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
  latitude = coalesce(public.shops.latitude, excluded.latitude),
  longitude = coalesce(public.shops.longitude, excluded.longitude),
  geofence_radius = greatest(coalesce(public.shops.geofence_radius, 150), excluded.geofence_radius),
  address = coalesce(nullif(public.shops.address, ''), excluded.address);
