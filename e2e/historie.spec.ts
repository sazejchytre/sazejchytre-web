/**
 * The public history as an anonymous visitor sees it (SC-007).
 *
 * The database must hold settled sample tips with at least one win and one
 * loss (`pnpm seed:tips`). Without them the tests fail; they never skip.
 */
import { expect, type Page, test } from '@playwright/test'

const rows = (page: Page) => page.locator('.history-table tbody tr')

const open = async (page: Page, path = '/historie') => {
  const response = await page.goto(path)

  expect(response?.status()).toBe(200)
  await expect(page.locator('h1')).toHaveText('Historie tipů')
}

/** The headline figures, as text. */
const figures = (page: Page) => page.locator('main dl').innerText()

test.describe('public history', () => {
  test('an anonymous visitor sees the losses without touching a filter', async ({
    page,
  }) => {
    expect(await page.context().cookies()).toEqual([])
    await open(page)

    const loss = rows(page).filter({ hasText: 'Prohra' }).first()
    const win = rows(page).filter({ hasText: 'Výhra' }).first()

    await expect(loss).toBeVisible()
    await expect(win).toBeVisible()

    for (const property of ['opacity', 'font-size', 'display']) {
      const css = (row: typeof loss) =>
        row.evaluate(
          (element, name) => getComputedStyle(element).getPropertyValue(name),
          property,
        )

      expect(await css(loss), property).toBe(await css(win))
    }
  })

  test('lists as many tips as the page says it has', async ({ page }) => {
    await open(page)

    const text = await page.getByText(/Vzorek: \d+/u).innerText()
    const settled = Number(/\d+/u.exec(text)?.[0])

    expect(settled).toBeGreaterThan(0)
    await expect(rows(page)).toHaveCount(settled)
  })

  test('the result filter changes the rows and no figure', async ({ page }) => {
    await open(page)

    const before = await figures(page)
    const losses = await rows(page).filter({ hasText: 'Prohra' }).count()
    const all = await rows(page).count()

    expect(losses).toBeGreaterThan(0)
    expect(losses).toBeLessThan(all)

    await page.getByLabel('Výsledek').selectOption({ label: 'Prohra' })
    await page.getByRole('button', { name: 'Použít filtr' }).click()

    await expect(page).toHaveURL(/vysledek=prohra/u)
    await expect(rows(page)).toHaveCount(losses)
    await expect(rows(page).filter({ hasText: 'Výhra' })).toHaveCount(0)
    await expect(page.getByText(`${losses} z ${all} tipů`)).toBeVisible()
    expect(await figures(page)).toBe(before)

    // A sort link keeps the filter; the reset link drops it.
    await page.locator('.history-table thead a').first().click()
    await expect(page).toHaveURL(/vysledek=prohra/u)
    await expect(rows(page)).toHaveCount(losses)
    await page.getByRole('link', { name: 'Zrušit filtr' }).click()
    await expect(rows(page)).toHaveCount(all)
  })

  test('the chart is the whole record under every result filter', async ({
    page,
  }) => {
    const chart = () =>
      page
        .locator('main svg[role="img"]')
        .first()
        .evaluate((svg) => svg.outerHTML)

    await open(page)
    const whole = await chart()

    expect(whole.length).toBeGreaterThan(0)

    for (const result of ['vyhra', 'prohra', 'vraceno']) {
      await open(page, `/historie?vysledek=${result}`)
      expect(await chart()).toBe(whole)
    }
  })

  test('the figures link to every row they count, not the filtered view', async ({
    page,
  }) => {
    // DESIGN.md rule 49.
    await open(page)

    const all = await rows(page).count()
    const before = await figures(page)

    await open(page, '/historie?vysledek=vyhra')
    expect(await rows(page).count()).toBeLessThan(all)

    // Exact: every figure link carries the same words as a hint for
    // assistive tech, after its own value.
    const toRows = page.getByRole('link', {
      name: 'Přejít na tipy',
      exact: true,
    })

    await expect(toRows).toHaveAttribute('href', '/historie#tipy')
    await toRows.click()
    await expect(page).not.toHaveURL(/vysledek=/u)
    await expect(rows(page)).toHaveCount(all)
    expect(await figures(page)).toBe(before)
  })

  test('each of the eight figures links to the rows it is computed from', async ({
    page,
  }) => {
    // DESIGN.md rule 49. Counts of one result go to that result, every other
    // figure to the whole record (D-027 point 3); the sort is kept, and no
    // figure or chart value changes on the way.
    const start = '/historie?razeni=odds&smer=asc&vysledek=prohra'
    const chart = () =>
      page
        .locator('main svg[role="img"]')
        .first()
        .evaluate((svg) => svg.outerHTML)

    await open(page, '/historie')
    const settled = await rows(page).count()
    const before = await figures(page)
    const chartBefore = await chart()

    const cases = [
      { label: 'Návratnost (ROI)', result: null },
      { label: 'Zisk', result: null },
      { label: 'Vyhodnocených tipů', result: null },
      { label: 'Vsazeno', result: null },
      { label: 'Průměrný kurz', result: null },
      { label: 'Vyhraných', result: { name: 'vyhra', badge: 'Výhra' } },
      { label: 'Prohraných', result: { name: 'prohra', badge: 'Prohra' } },
      { label: 'Vrácených', result: { name: 'vraceno', badge: 'Vráceno' } },
    ] as const

    for (const { label, result } of cases) {
      await open(page, start)

      const figure = page.locator('main dl > div').filter({
        has: page.locator('dt', {
          hasText: new RegExp(`^${label.replace(/[()]/gu, '\\$&')}$`, 'u'),
        }),
      })
      const link = figure.locator('dd a')

      await expect(link, label).toHaveCount(1)
      const value = (await link.innerText()).split(',')[0] ?? ''

      await link.click()
      await expect(page, label).toHaveURL(/razeni=odds&smer=asc/u)
      expect(await figures(page), label).toBe(before)
      expect(await chart(), label).toBe(chartBefore)

      if (result === null) {
        await expect(page, label).not.toHaveURL(/vysledek=/u)
        await expect(rows(page), label).toHaveCount(settled)
      } else {
        await expect(page, label).toHaveURL(
          new RegExp(`vysledek=${result.name}#tipy$`, 'u'),
        )
        const count = Number(value.replace(/\D/gu, ''))

        await expect(rows(page), label).toHaveCount(count)
        await expect(
          rows(page).filter({ hasNotText: result.badge }),
          label,
        ).toHaveCount(0)
      }
    }
  })

  test('a phone keeps every cell under its own heading for assistive tech', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 900 })
    await open(page)

    const table = page.getByRole('table')
    const headings = table.getByRole('columnheader')

    // Hidden from sight is fine; hidden from the accessibility tree is not.
    await expect(headings).toHaveCount(9)
    for (const name of ['Zápas', 'Tip', 'Výsledek']) {
      await expect(table.getByRole('columnheader', { name })).toHaveCount(1)
    }

    const count = await rows(page).count()

    for (let index = 0; index < count; index += 1) {
      await expect(rows(page).nth(index).getByRole('cell')).toHaveCount(9)
    }
  })

  test('with text at 200 % the figures links and the odds stay on a phone screen', async ({
    page,
  }) => {
    // DESIGN.md rule 19, for the parts this page adds. The chart and the
    // filter form are older and are not checked here.
    await page.setViewportSize({ width: 375, height: 900 })
    await open(page)
    await page.addStyleTag({ content: 'html { font-size: 200% !important; }' })

    const width = await page.evaluate(
      () => document.documentElement.clientWidth,
    )
    const rightEdges = await page
      .locator('.history-figures-actions, .history-table td[data-col="odds"]')
      .evaluateAll((elements) =>
        elements.map((element) => element.getBoundingClientRect().right),
      )

    expect(rightEdges.length).toBeGreaterThan(1)
    expect(Math.max(...rightEdges)).toBeLessThanOrEqual(width)
  })

  test('an unknown result lists everything', async ({ page }) => {
    await open(page)

    const all = await rows(page).count()

    await open(page, '/historie?vysledek=jen-vyhry')
    await expect(rows(page)).toHaveCount(all)
  })

  for (const width of [320, 375, 430, 768, 820, 1024, 1280]) {
    test(`fits a ${width} px screen with every row on it`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await open(page)
      await expect(rows(page).first()).toBeVisible()

      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      )

      expect(overflow).toBeLessThanOrEqual(0)
      await expect(
        rows(page).filter({ hasText: 'Prohra' }).first(),
      ).toBeVisible()
    })
  }
})
