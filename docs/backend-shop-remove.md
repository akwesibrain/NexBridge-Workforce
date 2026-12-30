# HR can remove shops (16 November 2026)

On **Field Monitoring → Assigned Shops**, HR can now:
- search shops from a bar at the top (name, town, area, address or shop ID);
- **Remove shop** from each shop card.

Adding a shop with its name and coordinates already exists: "+ Add shop manually" (`POST /hr/shops`).

## New route: `DELETE /hr/shops/:shopId`

Added in `supabase/functions/api/hr.ts`, just above `hrRoutes.post('/shops', …)`.

- **Company check:** `assertCompany` applies, so HR can only remove shops of their own companies.
- **Not a hard delete.** The route sets `shops.status = 'inactive'`, because attendance, visits, verifications and shop lists all reference `shops.shop_id`. Inactive shops already drop out of:
  - registration (`public.ts`, `.eq('status', 'active')`);
  - check-in;
  - HR shop lists (`hrShopLists.ts`);
  - the HR directory (`listShops`, which shows active shops only).
- **Refused while any employee has the shop on their list** (`employee_shops`). The error names the employees, so HR can move them first.
- **Audited:** writes an `audit_events` row with action "Shop removed" in the "Shifts & Shops" category.
- **Repeat calls are safe:** removing an already inactive shop returns `{ ok: true, alreadyRemoved: true }`.

**Existing behaviour to be aware of:** if an employee later registers a new shop with the same name, `public.ts` reactivates the inactive shop instead of creating a duplicate.

## Deploy

Redeploy the `api` Edge Function. No database change is needed.

## Tests

`tests/shop-remove-search.test.jsx` covers:
- search matching;
- the search bar placement;
- the remove dialog, including the case where removal is blocked;
- the service call;
- the route's rules.

# Shop details from coordinates (16 November 2026)

When HR enters coordinates, drops a pin or picks a match in **"+ Add shop manually"**, the form looks up the place there. It fills in **Shop Name, City / Town, Area and Address**.

**What gets filled**
- Only empty fields, or fields the lookup filled earlier. Anything HR typed is never overwritten, unless HR picks another nearby place.
- The form shows what was found, other named places nearby to pick from, and a warning if a shop is **already in the directory within 100 m**.

## New route: `GET /hr/geocode/reverse?lat=&lon=`

Added in `supabase/functions/api/hr.ts`, just above `GET /hr/geocode`. The rules are in `supabase/functions/_shared/rules/reverseGeocode.js`.

- **Coordinates are checked first.** Coordinates outside Ghana are refused with a hint that latitude and longitude may be swapped.
- **Nearby shops are listed.** The route returns `existingShops`: active shops of the HR user's companies within 100 m. This works even when lookup is switched off.
- **Same switch as the forward lookup:** if `settings.monitoring.locationProvider` is `none`, it returns `not-configured`.
- **Same rate limit:** `geocode:<hr id>`, 30 per minute, shared with the forward lookup.
- **Provider order:**
  1. Photon reverse, with a 150 m radius and up to 12 features. Named shops, amenities and buildings are preferred over roads.
  2. Nominatim reverse (`jsonv2`, `addressdetails`) as the fallback.
  - The timeout is 10 s, because Photon took about 7.5 s in testing.
- **Nothing is invented.** A field OpenStreetMap does not return stays empty, and nothing is cached or saved until HR saves the shop.

Response shape: `{ status, place: { name, town, area, address, region, kind, distanceM, provider }, candidates, existingShops, message? }`.

**Deploy:** redeploy the `api` Edge Function. No database change is needed.
