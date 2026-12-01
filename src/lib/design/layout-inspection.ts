/**
 * TEST SUPPORT: in-page checks that no text is cut off, spills, collides or
 * disappears. Runs inside `browser-harness.ts`.
 *
 * Everything is measured on rendered boxes: a `Range` rectangle per line of
 * every text node, and the boxes of links and buttons. `scrollWidth` plays no
 * part, because a clipping ancestor hides an overflow from it.
 *
 * Four kinds of problem, per page state:
 *
 *   - `clipped`: text outside the viewport, or outside an ancestor that
 *     clips its overflow;
 *   - `spills`: text, or the full height of one of its lines, outside an
 *     ancestor that is visibly a box (a border, a background), which is what
 *     a fixed height produces;
 *   - `overlaps`: two pieces of text on top of each other, text on top of a
 *     link or button that does not contain it, or two such controls;
 *   - content loss is the caller's comparison: `text` and `controls` list
 *     what is visible, by document position, so two states can be compared.
 *
 * `split` lists figures drawn over two lines. Under a user's override that
 * can be the only way to keep one whole in view; without it, it is a fault.
 *
 * A glyph box is taller than a tight line (the display headings set a line
 * height under 1.1), so vertical overshoot up to that difference, and
 * overlaps under a quarter of a line, are not problems.
 */

export type Inspection = {
  problems: string[]
  /** Document positions of the text nodes a sighted reader sees. */
  text: number[]
  /** Document positions of the visible links and buttons. */
  controls: number[]
  /** Every character on the page, hidden or not. */
  content: string
  /** Figures drawn over more than one line. */
  split: string[]
}

/** Defines `inspect(edge)`; needs the harness helpers. */
export const INSPECTION = String.raw`
const TOLERANCE = 1
const nameOf = (element) => {
  const name = [...element.classList].find((c) => c.startsWith('v3'))
  return name ? '.' + name : element.tagName.toLowerCase()
}
const labelOf = (node) =>
  nameOf(node.parentElement) + ' "' + node.textContent.trim().slice(0, 32) + '"'
const isBox = (style) =>
  ['Top', 'Right', 'Bottom', 'Left'].some(
    (side) => parseFloat(style['border' + side + 'Width']) > 0 && style['border' + side + 'Style'] !== 'none',
  ) || style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.backgroundImage !== 'none'

// A line taller than its glyphs has to fit its box as a whole: text whose
// lines no longer fit sits on the box's edge before any glyph leaves it.
const lineOutside = (r, leading, box) =>
  leading > 0 &&
  (r.top - leading < box.top - TOLERANCE || r.bottom + leading > box.bottom + TOLERANCE)

// Numbers a reader compares; breaking one across lines misreads easily.
const FIGURES =
  '.v3-dash__figure, .v3-roi, .v3-dash__stat-value, .v3-metric__figure, ' +
  '.v3-kpi__value, .v3-cell--odds, .v3-cell--profit, .v3-free__profit'

const inspect = (edge) => {
  const problems = new Set()
  const page = doc.querySelector('.v3')
  // Styles and boxes are read once per element and state.
  const facts = new Map()
  const fact = (element) => {
    let known = facts.get(element)
    if (!known) {
      const style = win.getComputedStyle(element)
      known = {
        display: style.display,
        overflowX: style.overflowX,
        overflowY: style.overflowY,
        lineHeight: parseFloat(style.lineHeight),
        visibility: style.visibility,
        box: element.getBoundingClientRect(),
        bounded: isBox(style),
      }
      facts.set(element, known)
    }
    return known
  }
  const text = textNodes(page)
    .map((node, index) => ({ node, index }))
    .filter(({ node }) => fact(node.parentElement).visibility !== 'hidden' && !screenReaderOnly(node))
    .map((entry) => ({ ...entry, rects: boxes(entry.node) }))
    .filter((entry) => entry.rects.length > 0)
  const controls = [...page.querySelectorAll('a, button')]
    .map((element, index) => ({ element, index }))
    .filter(({ element }) => !screenReaderOnly(element.firstChild ?? element))
    .map((entry) => ({ ...entry, rects: [...entry.element.getClientRects()].filter((r) => r.width > 0 && r.height > 0) }))
    .filter((entry) => entry.rects.length > 0)

  for (const { node, rects } of text) {
    const lineHeight = fact(node.parentElement).lineHeight
    for (const r of rects) {
      // Half the line height beyond the glyphs, on each side.
      const leading = Number.isFinite(lineHeight) ? (lineHeight - r.height) / 2 : 0
      const overshoot = Math.max(TOLERANCE, Number.isFinite(lineHeight) ? (r.height - lineHeight) / 2 + TOLERANCE : TOLERANCE)
      if (r.left < -TOLERANCE || r.right > edge + TOLERANCE) {
        problems.add('clipped: ' + labelOf(node) + ' by the viewport')
      }
      for (let a = node.parentElement; a && a !== doc.body; a = a.parentElement) {
        const { display, overflowX, overflowY, box, bounded } = fact(a)
        if (display === 'contents' || display === 'inline') continue
        const outX = r.left < box.left - TOLERANCE || r.right > box.right + TOLERANCE
        const outY = r.top < box.top - overshoot || r.bottom > box.bottom + overshoot
        if ((outX && overflowX !== 'visible') || (outY && overflowY !== 'visible')) {
          problems.add('clipped: ' + labelOf(node) + ' by ' + nameOf(a))
        } else if (bounded && (outX || outY || lineOutside(r, leading, box))) {
          problems.add('spills: ' + labelOf(node) + ' out of ' + nameOf(a) + (outX ? ' sideways' : ' vertically'))
        }
      }
    }
  }

  // Collisions: every box sorted by its top, compared only with boxes that
  // start before it ends.
  const items = [
    ...text.flatMap((t) => t.rects.map((r) => ({ r, node: t.node }))),
    ...controls.flatMap((c) => c.rects.map((r) => ({ r, control: c.element }))),
  ].sort((a, b) => a.r.top - b.r.top)
  const label = (item) =>
    item.node
      ? labelOf(item.node)
      : nameOf(item.control) + ' "' + (item.control.getAttribute('aria-label') ?? item.control.textContent.trim().slice(0, 32)) + '"'
  const related = (a, b) => {
    if (a.node && b.node) return a.node === b.node
    if (a.control && b.control) return a.control.contains(b.control) || b.control.contains(a.control)
    return a.node ? b.control.contains(a.node) : a.control.contains(b.node)
  }
  for (let i = 0; i < items.length; i++) {
    const a = items[i]
    for (let j = i + 1; j < items.length && items[j].r.top < a.r.bottom; j++) {
      const b = items[j]
      if (
        Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left) > TOLERANCE &&
        Math.min(a.r.bottom, b.r.bottom) - b.r.top > 0.25 * Math.min(a.r.height, b.r.height) &&
        !related(a, b)
      ) {
        problems.add('overlaps: ' + [label(a), label(b)].sort().join(' and '))
      }
    }
  }

  return {
    problems: [...problems],
    text: text.map((entry) => entry.index),
    controls: controls.map((entry) => entry.index),
    content: page.textContent,
    split: [...page.querySelectorAll(FIGURES)]
      .flatMap((element) => textNodes(element))
      .filter((node) => new Set(boxes(node).map((r) => Math.round(r.top))).size > 1)
      .map(labelOf),
  }
}
`
