import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const list = JSON.parse(readFileSync('docs/data/shoprite-ghana.json', 'utf8'))
const sql = readFileSync('supabase/migrations/20261116160000_shoprite_ghana_branches.sql', 'utf8')
const rows = [...sql.matchAll(/\('(shop-(?:rtl|ops)-shoprite-[a-z-]+)', '([a-z-]+)', '([^']+)', '([^']*)', '([^']*)', '([^']*)', ([-\d.]+)::double precision, ([-\d.]+)::double precision/g)]
  .map((m) => ({ shopId: m[1], companyId: m[2], name: m[3], area: m[5], address: m[6], latitude: Number(m[7]), longitude: Number(m[8]) }))

describe('Shoprite Ghana branches migration', () => {
  it('adds every branch in the list for both companies, with the list’s exact details', () => {
    expect(rows).toHaveLength(list.locations.length * 2)
    for (const loc of list.locations) {
      for (const companyId of ['retail', 'operations']) {
        const row = rows.find((r) => r.name === loc.name && r.companyId === companyId)
        expect(row, `${loc.name} for ${companyId}`).toBeTruthy()
        expect(row).toMatchObject({ area: loc.area, address: loc.address, latitude: loc.latitude, longitude: loc.longitude })
      }
    }
  })

  it('renames the existing OpenStreetMap Accra Mall Shoprite instead of duplicating it', () => {
    expect(sql).toMatch(/update public\.shops[\s\S]*shop_name = 'Shoprite Accra Mall'[\s\S]*shop-rtl-osm-n493756516/)
    expect(sql).toMatch(/where not exists \([\s\S]*lower\(ex\.shop_name\) = lower\(s\.shop_name\)/)
    expect(sql).toContain('on conflict (shop_id) do update')
  })

  it('records the Carrefour change and that coordinates need checking', () => {
    expect(sql).toContain('Carrefour since 12 Nov 2026')
    expect(sql).toMatch(/approximate/)
  })
})
