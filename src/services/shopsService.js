/**
 * Shop directory. A shop is the outlet a field employee works in. Employee
 * records reference a shop by ID only.
 *
 * Coordinates are never invented: only HR can set them, from a lookup they
 * confirmed, a map pin, their own entry, or a GPS reading a field employee
 * took at the shop.
 */

import {
  formatShopCoordinates,
  shopDisplayName,
  shopFromRow,
  shopLocationText,
} from '../../supabase/functions/_shared/rules/facts.js'
import { validateCoordinates, validateNewShop } from '../../supabase/functions/_shared/rules/registration.js'
import { api, submit } from './backend/client'
import { refresh, rows } from './backend/cache'

export { formatShopCoordinates, shopDisplayName, shopLocationText, validateCoordinates, validateNewShop }

export const GEOFENCE_RADIUS_M = 150

export const LOCATION_SOURCES = {
  geocoded: 'found by location lookup and confirmed by HR',
  'map-adjusted': 'placed on the map by HR',
  manual: 'entered by HR',
  captured: 'captured at the shop and confirmed by HR',
}

const clean = (value) => (value ?? '').trim().replace(/\s+/g, ' ')
const key = (value) => clean(value).toLowerCase()

/** Shops the registration form may offer. It has no sign-in, so it fetches its own. */
const publicShops = new Map()

export async function loadPublicShops(companyId) {
  const { shops } = await api(`/public/shops?companyId=${encodeURIComponent(companyId)}`)
  shops.forEach((shop) => {
    publicShops.set(shop.shopId, shopFromRow({
      shop_id: shop.shopId,
      company_id: shop.companyId,
      shop_name: shop.shopName,
      town: shop.town,
      area: shop.area,
      address: shop.address,
      location_label: shop.locationLabel ?? '',
      latitude: null,
      longitude: null,
      status: 'active',
    }))
  })
}

function allShops() {
  const loaded = rows('shops').map(shopFromRow)
  return loaded.length ? loaded : [...publicShops.values()]
}

export function searchShops(companyId, query) {
  const term = key(query)
  const shops = listShops(companyId)
  if (!term) return shops
  return shops.filter((s) => [s.baseName, s.town, s.area, s.address, s.locationLabel].some((value) => key(value).includes(term)))
}

export function findDuplicateShop(companyId, shopName, town, area = '') {
  return allShops().find((s) => s.companyId === companyId && key(s.baseName) === key(shopName) && key(s.town) === key(town) && key(s.area) === key(area)) ?? null
}

const ASSIGNMENT_TABLES = [
  'employee_shops',
  'employee_shop_changes',
  'employees',
  'shop_assignments',
  'notifications',
  'notification_history',
]

/** @returns {Promise<{ shop?: object, assignedStaffIds?: string[], ok?: true } | { error?: string, errors: object }>} */
export async function createShop(values) {
  const result = await submit('/hr/shops', {
    method: 'POST',
    body: values,
  })
  if (result?.errors || result?.error) return result
  const hasAssignments = Array.isArray(values?.assignStaffIds) && values.assignStaffIds.length > 0
  await refresh('shops', 'audit_events', ...(hasAssignments ? ASSIGNMENT_TABLES : []))
  return result
}

/**
 * Remove a shop from the directory (`DELETE /hr/shops/:shopId`). The server marks
 * it inactive, so past attendance and visits keep their shop, and refuses while
 * any employee still has it on their shop list.
 * @returns {Promise<{ ok: true } | { errors: object }>}
 */
export async function removeShop(shopId) {
  const result = await submit(`/hr/shops/${encodeURIComponent(shopId)}`, { method: 'DELETE' })
  if (result?.errors || result?.error) return result
  await refresh('shops', 'audit_events')
  return result
}

/** Text a shop is searched by: name, town, area, address, nearby landmarks and ID. */
export function shopMatches(shop, query) {
  const q = key(query)
  if (!q) return true
  const haystack = key([shop.shopName, shop.town, shop.area, shop.address, shop.addressLine, shop.locationLabel, shop.shopId].filter(Boolean).join(' '))
  return q.split(' ').every((word) => haystack.includes(word))
}

/** Validate HR manual shop creation inputs before calling `createShop`. */
export function validateHrShopForm(values = {}) {
  const errors = {}
  const shopName = clean(values.shopName)
  const town = clean(values.town)
  const area = clean(values.area)
  if (shopName.length < 2) errors.shopName = 'Enter the shop name (at least 2 characters).'
  if (town.length < 2) errors.town = 'Enter the city or town (at least 2 characters).'

  const rawRadius = String(values.geofenceRadius ?? '').trim()
  if (rawRadius !== '') {
    const num = Number(rawRadius)
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 25 || num > 2000) {
      errors.geofenceRadius = 'Geofence radius must be a whole number between 25 and 2000 metres.'
    }
  }

  if (!errors.shopName && !errors.town && values.companyId) {
    const dup = findDuplicateShop(values.companyId, shopName, town, area)
    if (dup) {
      errors.shopName = `${dup.shopName} already exists in this company's shop directory.`
    }
  }
  return errors
}

/**
 * Build the request payload for `POST /hr/shops` (`createShop`) from form state,
 * optional confirmed `ShopLocationPicker` coordinates, and optional assigned staff IDs.
 */
export function buildCreateShopPayload(companyId, form = {}, loc = null, assignStaffIds = []) {
  const rawRadius = String(form.geofenceRadius ?? '').trim()
  const radiusNum = rawRadius === '' ? GEOFENCE_RADIUS_M : Number(rawRadius)
  const cleanedStaffIds = Array.isArray(assignStaffIds)
    ? assignStaffIds.map((id) => String(id ?? '').trim()).filter(Boolean)
    : []
  return {
    companyId,
    shopName: String(form.shopName ?? '').trim(),
    town: String(form.town ?? '').trim(),
    area: String(form.area ?? '').trim(),
    address: String(form.address ?? '').trim(),
    geofenceRadius: Number.isFinite(radiusNum) ? radiusNum : GEOFENCE_RADIUS_M,
    ...(loc && Number.isFinite(loc.latitude) && Number.isFinite(loc.longitude)
      ? {
        latitude: loc.latitude,
        longitude: loc.longitude,
        locationSource: loc.locationSource ?? 'manual',
        locationLabel: loc.locationLabel ?? null,
      }
      : {}),
    ...(cleanedStaffIds.length > 0 ? { assignStaffIds: cleanedStaffIds } : {}),
  }
}

/**
 * Automatically open the manual coordinate drawer whenever automatic lookup
 * returns `status === 'error'` so HR can immediately enter Latitude / Longitude.
 */
export function nextManualAfterLookup(prevManual, lookupResult) {
  if (lookupResult?.status === 'error') {
    return { ...prevManual, open: true }
  }
  return prevManual
}

/**
 * Validate manually entered coordinates and produce a draft location object.
 */
export function parseManualCoordinates(manual = {}) {
  const latRaw = String(manual.latitude ?? '').trim()
  const lngRaw = String(manual.longitude ?? '').trim()
  const errs = validateCoordinates(latRaw, lngRaw)
  if (latRaw === '' || lngRaw === '') {
    errs.latitude = 'Enter both latitude and longitude.'
  }
  if (Object.keys(errs).length) {
    return { error: Object.values(errs)[0], draft: null }
  }
  return {
    error: '',
    draft: {
      latitude: Number(latRaw),
      longitude: Number(lngRaw),
      locationSource: 'manual',
      locationLabel: null,
    },
  }
}

/** @returns {Promise<{ ok: true, assignedStaffIds?: string[] } | { errors: object }>} */
export async function setShopLocation(
  shopId,
  { latitude, longitude, locationSource, locationLabel, geofenceRadius, assignStaffIds, assignMode } = {},
) {
  const cleanedStaffIds = Array.isArray(assignStaffIds)
    ? assignStaffIds.map((id) => String(id ?? '').trim()).filter(Boolean)
    : []
  const body = {
    ...(latitude !== undefined && latitude !== null && latitude !== ''
      ? { latitude, longitude, locationSource, locationLabel }
      : {}),
    ...(geofenceRadius !== undefined && geofenceRadius !== null && geofenceRadius !== ''
      ? { geofenceRadius: Number(geofenceRadius) }
      : {}),
    ...(cleanedStaffIds.length > 0 ? { assignStaffIds: cleanedStaffIds, assignMode } : {}),
  }
  const result = await submit(`/hr/shops/${encodeURIComponent(shopId)}/location`, {
    method: 'PATCH',
    body,
  })
  if (result.errors) return result
  await refresh('shops', 'audit_events', ...(cleanedStaffIds.length > 0 ? ASSIGNMENT_TABLES : []))
  return result
}

/**
 * Add `shopId` to one or more field employees' assigned shop lists (`1..7` shops)
 * without wiping out their existing assigned shops (`mode: 'append' | 'primary'`).
 */
export async function assignEmployeesToShop(shopId, { staffIds = [], mode = 'append' } = {}) {
  const cleanedStaffIds = Array.isArray(staffIds)
    ? staffIds.map((id) => String(id ?? '').trim()).filter(Boolean)
    : []
  const result = await submit(`/hr/shops/${encodeURIComponent(shopId)}/assign`, {
    method: 'POST',
    body: { staffIds: cleanedStaffIds, mode },
  })
  if (result?.errors || result?.error) return result
  await refresh(...ASSIGNMENT_TABLES, 'audit_events')
  return result
}

export function getShop(shopId) {
  return allShops().find((s) => s.shopId === shopId) ?? null
}

export function listShops(companyId, { activeOnly = true } = {}) {
  return allShops().filter((s) => s.companyId === companyId && (!activeOnly || s.status === 'active'))
}

export function listAllShops() {
  return allShops()
}

/** Readings taken at shops that HR has not decided on yet, keyed by shop, oldest first. */
export function pendingLocationProposals() {
  const names = new Map(rows('employees').map((e) => [e.staff_id, e.full_name]))
  const byShop = new Map()
  rows('shop_location_proposals').filter((p) => p.status === 'pending').forEach((p) => {
    const list = byShop.get(p.shop_id) ?? []
    list.push({
      id: p.id,
      shopId: p.shop_id,
      staffId: p.staff_id,
      proposer: names.get(p.staff_id) || p.staff_id,
      latitude: p.latitude,
      longitude: p.longitude,
      accuracyM: p.accuracy_m,
      proposedAt: p.proposed_at,
    })
    byShop.set(p.shop_id, list)
  })
  return byShop
}

/** Use a reading taken at the shop as its location. @returns {Promise<{ ok: true } | { errors: object }>} */
export async function acceptLocationProposal(shopId, proposalId) {
  const result = await submit(`/hr/shops/${encodeURIComponent(shopId)}/location`, { method: 'PATCH', body: { proposalId } })
  await refresh('shops', 'shop_location_proposals', 'audit_events')
  return result
}

/** Decide a reading is not the shop's location. The shop is not changed. */
export async function dismissLocationProposal(proposalId) {
  const result = await submit(`/hr/shop-location-proposals/${encodeURIComponent(proposalId)}/dismiss`, { method: 'POST' })
  await refresh('shop_location_proposals', 'audit_events')
  return result
}
