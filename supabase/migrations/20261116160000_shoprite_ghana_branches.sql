-- Shoprite Ghana branches in Greater Accra, for BOTH Retail and Operations.
-- Source: HR-supplied list (docs/data/shoprite-ghana.json), 16 Nov 2026.
-- Coordinates are approximate branch-level map references: HR should check the
-- exact entrance on the map (Field Monitoring -> Assigned Shops -> Change location)
-- before relying on the geofence. Large-mall stores get a 250 m geofence, as in
-- 20261116125000_multi_branch_chains_and_spintex.sql.
-- Note from the list: these are former Shoprite locations; Carrefour began
-- operating at the former Accra Mall Shoprite site on 12 November 2026.
-- Idempotent: re-running updates nothing twice and never duplicates a branch.

-- 1. The OpenStreetMap import already has the Accra Mall Shoprite as "Shoprite"
--    (OSM n493756516, same coordinates). Name it properly instead of adding a duplicate.
update public.shops
set
  shop_name = 'Shoprite Accra Mall',
  town = 'Accra',
  area = 'Tetteh Quarshie',
  address = 'Tetteh Quarshie Avenue, Accra Mall, Accra, Ghana',
  location_label = 'Shoprite Accra Mall (now operated by Carrefour since 12 Nov 2026), Tetteh Quarshie Avenue, Accra Mall',
  geofence_radius = greatest(coalesce(geofence_radius, 150), 250)
where shop_id in ('shop-rtl-osm-n493756516', 'shop-ops-osm-n493756516')
  and shop_name = 'Shoprite';

-- 2. Add the branches (and the Accra Mall one where the OSM row does not exist).
with seed_rows (shop_id, company_id, shop_name, town, area, address, latitude, longitude, location_label) as (
  values
    ('shop-rtl-shoprite-accra-mall', 'retail', 'Shoprite Accra Mall', 'Accra', 'Tetteh Quarshie', 'Tetteh Quarshie Avenue, Accra Mall, Accra, Ghana', 5.621654::double precision, -0.173729::double precision, 'Shoprite Accra Mall (now operated by Carrefour since 12 Nov 2026), Tetteh Quarshie Avenue, Accra Mall'),
    ('shop-ops-shoprite-accra-mall', 'operations', 'Shoprite Accra Mall', 'Accra', 'Tetteh Quarshie', 'Tetteh Quarshie Avenue, Accra Mall, Accra, Ghana', 5.621654::double precision, -0.173729::double precision, 'Shoprite Accra Mall (now operated by Carrefour since 12 Nov 2026), Tetteh Quarshie Avenue, Accra Mall'),
    ('shop-rtl-shoprite-achimota-mall', 'retail', 'Shoprite Achimota Mall', 'Accra', 'Achimota', 'Corner Nsawam and St. Johns Dome Road, Achimota, Accra, Ghana', 5.638705::double precision, -0.241323::double precision, 'Shoprite Achimota Mall, near Dome, St. Johns, Mile 7 and Achimota Forest'),
    ('shop-ops-shoprite-achimota-mall', 'operations', 'Shoprite Achimota Mall', 'Accra', 'Achimota', 'Corner Nsawam and St. Johns Dome Road, Achimota, Accra, Ghana', 5.638705::double precision, -0.241323::double precision, 'Shoprite Achimota Mall, near Dome, St. Johns, Mile 7 and Achimota Forest'),
    ('shop-rtl-shoprite-osu-glahco', 'retail', 'Shoprite Osu GLAHCO', 'Accra', 'Osu', 'Oxford Street Mall, Osu, Accra, Ghana', 5.5604777::double precision, -0.1821267::double precision, 'Shoprite Osu GLAHCO, near Danquah Circle, Oxford Street, Osu Night Market and Osu 5 Junction'),
    ('shop-ops-shoprite-osu-glahco', 'operations', 'Shoprite Osu GLAHCO', 'Accra', 'Osu', 'Oxford Street Mall, Osu, Accra, Ghana', 5.5604777::double precision, -0.1821267::double precision, 'Shoprite Osu GLAHCO, near Danquah Circle, Oxford Street, Osu Night Market and Osu 5 Junction'),
    ('shop-rtl-shoprite-west-hills-mall', 'retail', 'Shoprite West Hills Mall', 'Accra', 'Weija', 'West Hills Mall, Accra-Cape Coast Road, Weija, Accra, Ghana', 5.5452204::double precision, -0.34371883::double precision, 'Shoprite West Hills Mall, near Weija Junction, New Weija, Kasoa Road and Weija-Gbawe'),
    ('shop-ops-shoprite-west-hills-mall', 'operations', 'Shoprite West Hills Mall', 'Accra', 'Weija', 'West Hills Mall, Accra-Cape Coast Road, Weija, Accra, Ghana', 5.5452204::double precision, -0.34371883::double precision, 'Shoprite West Hills Mall, near Weija Junction, New Weija, Kasoa Road and Weija-Gbawe'),
    ('shop-rtl-shoprite-junction-mall', 'retail', 'Shoprite Junction Mall', 'Nungua', 'Nungua', 'The Junction Mall, Nungua Police Barrier, Nungua, Greater Accra, Ghana', 5.613512::double precision, -0.072095::double precision, 'Shoprite Junction Mall, near Nungua Police Barrier, Nungua Market, Sakumono and Tema Beach Road'),
    ('shop-ops-shoprite-junction-mall', 'operations', 'Shoprite Junction Mall', 'Nungua', 'Nungua', 'The Junction Mall, Nungua Police Barrier, Nungua, Greater Accra, Ghana', 5.613512::double precision, -0.072095::double precision, 'Shoprite Junction Mall, near Nungua Police Barrier, Nungua Market, Sakumono and Tema Beach Road')
)
insert into public.shops (
  shop_id, company_id, shop_name, town, area, address, latitude, longitude,
  geofence_radius, location_source, location_label, status, source, created_by
)
select
  s.shop_id, s.company_id, s.shop_name, s.town, s.area, s.address, s.latitude, s.longitude,
  250, 'manual', s.location_label, 'active', 'Shoprite Ghana list (HR)', 'HR import'
from seed_rows s
where not exists (
  select 1
  from public.shops ex
  where ex.company_id = s.company_id
    and lower(ex.shop_name) = lower(s.shop_name)
    and ex.shop_id <> s.shop_id
)
on conflict (shop_id) do update
set
  latitude = coalesce(public.shops.latitude, excluded.latitude),
  longitude = coalesce(public.shops.longitude, excluded.longitude),
  geofence_radius = greatest(coalesce(public.shops.geofence_radius, 150), excluded.geofence_radius),
  address = coalesce(nullif(public.shops.address, ''), excluded.address);
