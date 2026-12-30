/**
 * Employee categories, derived from the job position. Shared by the browser and
 * the server — `supabase/functions/_shared/rules/categories.js` and
 * `src/constants/employeeCategories.js` are kept byte-for-byte identical.
 *
 *   Warehouse Workers      clock in → break out → break in → clock out; working
 *                          hours exclude the breaks actually scanned.
 *   Sales Representatives  visit mini-markets; company hours; NO scheduled
 *                          break; outlet visits & random SMS checks recorded.
 *   Supervisors            visit larger outlets (China Mall, Melcom…) and move
 *                          between several shops; company hours; NO scheduled
 *                          break; outlet visits & random SMS checks recorded.
 *   Merchandisers          allocated shop(s); random SMS verification checks.
 *   Office & other staff   everyone else; company hours and default break.
 */

export const CATEGORIES = {
  warehouse: {
    id: 'warehouse',
    label: 'Warehouse Workers',
    single: 'Warehouse Worker',
    breaks: 'scanned',
    monitoring: null,
    description: 'Scan out for break and back in; breaks are taken off working hours.',
  },
  'sales-rep': {
    id: 'sales-rep',
    label: 'Sales Representatives',
    single: 'Sales Representative',
    breaks: 'none',
    monitoring: 'visits',
    description: 'Visit mini-markets; company working hours; no scheduled break; random SMS checks.',
  },
  merchandiser: {
    id: 'merchandiser',
    label: 'Merchandisers',
    single: 'Merchandiser',
    breaks: 'scheduled',
    monitoring: 'shop',
    description: 'Work at allocated shop(s); random SMS verification checks.',
  },
  supervisor: {
    id: 'supervisor',
    label: 'Supervisors',
    single: 'Supervisor',
    breaks: 'none',
    monitoring: 'visits',
    description: 'Visit several retail outlets a day; company working hours; no scheduled break; random SMS checks.',
  },
  office: {
    id: 'office',
    label: 'Office & other staff',
    single: 'Office & other staff',
    breaks: 'scheduled',
    monitoring: null,
    description: 'Company working hours and the default break.',
  },
}

/** Field categories: each has a shop list, live tracking, and random SMS checks on duty. */
export const TRACKED_CATEGORIES = ['supervisor', 'sales-rep', 'merchandiser']

/** The four field/warehouse categories that have their own reports. */
export const REPORT_CATEGORIES = ['warehouse', 'sales-rep', 'merchandiser', 'supervisor']

/** Most shops on one employee's list. */
export const MAX_SHOPS = 7

const NON_FIELD_PRIVILEGED =
  /\b(admin|administrator|hr|human resources|warehouse|manager|superintendent|director|chief|head of)\b/i

/** Category for a job position. */
export function categoryForPosition(position) {
  const p = String(position ?? '').trim().toLowerCase()
  if (p === 'merchandiser' || p.startsWith('merchandiser') || p.startsWith('mechaniz') || p.startsWith('mechanis')) return 'merchandiser'
  if (p === 'sales representative' || p === 'sales rep' || p.startsWith('sales rep')) return 'sales-rep'
  if (p.includes('warehouse')) return 'warehouse'
  if (p.includes('supervisor') || p.includes('suppervisor')) return 'supervisor'
  return 'office'
}

/** Whether the position is a tracked field role (Sales Rep, Supervisor, Merchandiser). */
export function needsShopList(position) {
  return TRACKED_CATEGORIES.includes(categoryForPosition(position))
}

/** Field supervisor titles (excludes managers/directors). Employees may choose them at registration (16 Nov 2026). */
export function isFieldSupervisor(position) {
  const p = String(position ?? '').trim().toLowerCase()
  return (p.includes('supervisor') || p.includes('suppervisor')) && !NON_FIELD_PRIVILEGED.test(p)
}

export function categoryLabel(categoryId, { single = false } = {}) {
  const c = CATEGORIES[categoryId] ?? CATEGORIES.office
  return single ? c.single : c.label
}

/** Whether the category records outlet visits (Sales Reps and Supervisors). */
export function recordsVisits(categoryId) {
  return CATEGORIES[categoryId]?.monitoring === 'visits'
}
