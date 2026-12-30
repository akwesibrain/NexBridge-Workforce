/**
 * Shops a field employee (Sales Representative, Merchandiser, Supervisor) works at:
 * at least MIN_SHOPS and at most MAX_SHOPS — 1 shop, plus up to 6 more.
 * They can tick shops from the company's list and add shops that are not in
 * it yet.
 *
 * The backend currently stores ONE primary shop on employees plus the full list
 * in employee_shops. `backendShopFields` keeps the legacy fields (`shopMode`,
 * `assignedShopId`, `newShop`) pointing at the first shop, and the form also
 * sends the full set (`assignedShopIds`, `newShops`).
 */
import { requiresShop } from '../services/shopAssignmentService'
import { findDuplicateShop, validateNewShop } from '../services/shopsService'

export const MIN_SHOPS = 1
export const MAX_SHOPS = 7

export const EMPTY_NEW_SHOP = { shopName: '', town: '', area: '', address: '', latitude: '', longitude: '', locationSource: null, locationLabel: null }

const clean = (value) => String(value ?? '').trim().replace(/\s+/g, ' ')
const key = (value) => clean(value).toLowerCase()

/** Ticked shops plus shops being added. */
export function selectedShopCount(data) {
  return (data?.assignedShopIds?.length ?? 0) + (data?.newShops?.length ?? 0)
}

/** The fields the backend reads today, pointing at the first shop. */
export function backendShopFields(assignedShopIds, newShops) {
  const ids = Array.isArray(assignedShopIds) ? assignedShopIds : []
  const added = Array.isArray(newShops) ? newShops : []
  if (ids.length) return { shopMode: 'existing', assignedShopId: ids[0], newShop: added[0] ?? { ...EMPTY_NEW_SHOP } }
  if (added.length) return { shopMode: 'new', assignedShopId: null, newShop: added[0] }
  return { shopMode: 'existing', assignedShopId: null, newShop: { ...EMPTY_NEW_SHOP } }
}

/**
 * Per-field validation for a manually entered shop during registration,
 * including duplicate detection against both the company's directory and
 * earlier manual rows in `allNewShops`.
 */
export function validateNewShopFields(shop, { companyId = '', allNewShops = [], index = 0 } = {}) {
  const raw = shop && typeof shop === 'object' ? shop : {}
  const errors = { ...validateNewShop(raw) }
  if (!errors.shopName && !errors.town && !errors.area) {
    const dup = findDuplicateShop(companyId, raw.shopName, raw.town, raw.area ?? '')
    if (dup) {
      errors.duplicate = `${dup.shopName} is already in the list — tick it there instead.`
      errors.duplicateShop = dup
      return errors
    }
    const list = Array.isArray(allNewShops) ? allNewShops : []
    for (let j = 0; j < index && j < list.length; j += 1) {
      const other = list[j]
      if (
        other &&
        key(other.shopName) === key(raw.shopName) &&
        key(other.town) === key(raw.town) &&
        key(other.area) === key(raw.area)
      ) {
        errors.duplicate = `${clean(raw.shopName)} is already added above.`
        break
      }
    }
  }
  return errors
}

/** '' when the shops are fine, otherwise the first problem to show. */
export function validateShopCount(data) {
  if (!requiresShop(data.position)) return ''
  const n = selectedShopCount(data)
  if (n < MIN_SHOPS) return 'Choose the shop you work at, or add it if it is not in the list.'
  if (n > MAX_SHOPS) return `You can choose up to ${MAX_SHOPS} shops.`
  const newShops = data.newShops ?? []
  for (const [i, shop] of newShops.entries()) {
    const label = (newShops.length > 1 ? `New shop ${i + 1}: ` : '')
    const errors = validateNewShopFields(shop, { companyId: data.companyId, allNewShops: newShops, index: i })
    const firstFieldMsg = errors.shopName || errors.town || errors.area || errors.latitude || errors.duplicate
    if (firstFieldMsg) return label + firstFieldMsg
  }
  return ''
}
