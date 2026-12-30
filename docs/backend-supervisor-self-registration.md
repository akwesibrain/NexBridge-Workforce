# Supervisors can register themselves (16 November 2026)

**Company decision:** employees may choose the **Supervisor** job position when they register on their own phone. Supervisors work in the field. Like Sales Representatives and Merchandisers, they enter the shops they work at (1 to 7) and are tracked between clock-in and clock-out.

## What changed

**One rule in `supabase/functions/_shared/rules/registration.js`.** `validateJobPosition()` now accepts the three field supervisor titles, from anyone:
- Supervisor
- Field Supervisor
- Sales Supervisor

**Still refused** from self-registration, and from HR as before: admin, administrator, HR, human resources, manager, superintendent, director, chief, head of, and combined titles such as "Supervisor Manager".

The `allowFieldSupervisor` option is kept so that existing callers still work. It no longer changes the result.

**Comments only:** `supabase/functions/_shared/rules/categories.js`.

## Already in place, so nothing to build

- `needsShopList()` already includes `supervisor`, so `parseRegistration()` requires 1 to 7 shops from a self-registered Supervisor.
- Live tracking (`TRACKED_CATEGORIES`) and outlet visits (`canRecordVisits` in `api/public.ts`) already include Supervisors.
- The job title gives no extra access. Supervisor is only a field category, not an HR role.

## What the backend developer needs to do

1. **Redeploy the `api` Edge Function.** Until then, the live server keeps refusing "Supervisor" at `POST` registration (`api/public.ts` calls `parseRegistration(body)`), even though the app accepts it.
2. No database change is needed.

## Tests

`tests/shop-lists.test.js`:
- a self-registered Supervisor, Field Supervisor or Sales Supervisor is accepted with their shops;
- a Supervisor still needs at least one shop;
- HR, admin and manager titles are still refused;
- HR can still add a Supervisor.
