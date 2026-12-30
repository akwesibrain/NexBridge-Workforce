import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * MapLibre's stylesheet is loaded on demand, after the app's CSS, and sets
 * `.maplibregl-map { position: relative }` on the map container. A
 * single-class rule for the container loses to it and the map collapses to
 * zero height (a blank tracker). Every rule that sizes `.map-view` must
 * therefore use at least two classes.
 */
function mapViewSizingSelectors(css) {
  const out = []
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const [, selectorText, body] = match
    if (!/position\s*:\s*absolute/.test(body)) continue
    for (const selector of selectorText.split(',').map((s) => s.trim())) {
      if (/\.map-view(?![\w-])/.test(selector)) out.push(selector)
    }
  }
  return out
}

const classCount = (selector) => (selector.match(/\.[\w-]+/g) ?? []).length

describe('map container CSS outranks MapLibre’s own stylesheet', () => {
  for (const file of ['src/styles/live-tracker.css', 'src/styles/shops.css']) {
    it(`${file} sizes .map-view with a selector of two or more classes`, () => {
      const selectors = mapViewSizingSelectors(readFileSync(file, 'utf8'))
      expect(selectors.length).toBeGreaterThan(0)
      for (const selector of selectors) expect(classCount(selector), selector).toBeGreaterThanOrEqual(2)
    })
  }
})
