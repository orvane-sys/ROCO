// check-layout, section 21: the smallest screen ROCO is checked on (320x640 px) with text at 130 %, on the sample. Every button of the toolbar
// is whole on screen, every control of the G1 monitor and of the workbench can be brought on screen, and the workbench has room.
import { PAGE_READY_MS } from './lib-browser.mjs'
import { on, reachable, textSize } from './lib-missing-parts.mjs'

/** The height the workbench keeps at that size while a recording is open. */
const WORKBENCH_MIN = 200
const ROW = 'section[aria-labelledby=replay-heading]'
const SAMPLE = { query: '?demo=1' }

const resize = async (page, width, height, percent) => {
  await page.setViewportSize({ width, height })
  await textSize(page, percent)
}

/** The buttons of the toolbar that are not whole on screen. */
const cutButtons = (page) =>
  page.evaluate(() => {
    const all = [...document.querySelectorAll('nav[aria-label="Workspaces and settings"] button')].filter((b) => b.getClientRects().length > 0)
    const cut = all.filter((b) => {
      const r = b.getBoundingClientRect()
      return r.left < 0 || r.right > innerWidth + 0.5
    })
    return { count: all.length, cut: cut.map((b) => `${b.getAttribute('aria-label') ?? b.textContent} ends at ${Math.round(b.getBoundingClientRect().right)} of ${innerWidth}`) }
  })
const toolbarIsWhole = async (page, ok, least) => {
  const { count, cut } = await cutButtons(page)
  ok(count >= least && cut.length === 0, `every button of the toolbar is whole on screen (${count} buttons; cut: ${cut.join(', ') || 'none'})`)
}

/** Every control in the page's main area that somebody can see can be brought on screen with nothing over it. */
async function allReachable(page, ok, least) {
  const not = []
  let count = 0
  for (const control of await page.$$('main :is(button, select, input, summary, a[href], [tabindex="0"])')) {
    const name = await control.evaluate((e) => {
      const r = e.getBoundingClientRect()
      return r.width > 4 && r.height > 4 ? `${e.tagName.toLowerCase()} "${(e.getAttribute('aria-label') || e.textContent || e.id).trim().slice(0, 40)}"` : null
    }).catch(() => null)
    if (name === null) continue
    count++
    if (!(await reachable(control, true))) not.push(name)
  }
  ok(count >= least && not.length === 0, `every control can be brought on screen (${not.length} of ${count} cannot: ${not.slice(0, 5).join(', ') || 'none'})`)
}

const rowOf = (page) =>
  page.evaluate((row) => {
    const el = document.querySelector(row)
    const main = el.closest('main')
    return { sticky: getComputedStyle(el).position === 'sticky', share: el.offsetHeight / main.clientHeight, gap: main.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom }
  }, ROW)
/** Waits for the row to be stuck, or not: it is measured again when its size or the page's changes. */
const rowTurns = (page, sticky) =>
  page.waitForFunction(([row, sticky]) => (getComputedStyle(document.querySelector(row)).position === 'sticky') === sticky, [ROW, sticky], { timeout: 3000 }).then(() => true, () => false)

/** 21.1: the G1 monitor. */
export async function smallMonitorCases({ browser, url, check }) {
  await Promise.all(
    [['Run', 5], ['Analyze', 5], ['Review', 5]].map(([tab, least]) =>
      on(browser, url, check, `21, G1 monitor, ${tab}, 320x640, text at 130 %`, SAMPLE, async ({ page }, ok) => {
        await page.waitForSelector(ROW, { timeout: PAGE_READY_MS })
        await page.getByRole('tab', { name: tab }).click()
        if (tab === 'Analyze') await page.locator('[data-action=freeze]').waitFor()
        await resize(page, 320, 640, 130)
        const free = await rowTurns(page, false)
        const row = await rowOf(page)
        ok(free, `the playback row scrolls with the page (it would take ${Math.round(row.share * 100)} % of the scroll area)`)
        await toolbarIsWhole(page, ok, 7)
        await allReachable(page, ok, least)
        ok(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), 'no sideways scroll')
      })
    )
  )
}

/** 21.2: the playback row is stuck to the bottom edge exactly while it leaves room, also when the window or the text changes size. */
export async function playbackRowCases({ browser, url, check }) {
  await on(browser, url, check, '21, playback row', SAMPLE, async ({ page }, ok) => {
    await page.waitForSelector(ROW, { timeout: PAGE_READY_MS })
    for (const [width, height, percent, sticky] of [
      [390, 844, 100, true],
      [320, 640, 130, false],
      [768, 900, 130, true],
      [320, 640, 130, false],
      [390, 844, 100, true],
    ]) {
      await resize(page, width, height, percent)
      const at = `${width}x${height}, text at ${percent} %`
      const turned = await rowTurns(page, sticky)
      await page.evaluate(() => document.querySelector('main').scrollTo(0, 0))
      const row = await rowOf(page)
      ok(turned && row.sticky === row.share <= 0.35, `${at}: the row is ${sticky ? '' : 'not '}stuck, with ${Math.round(row.share * 100)} % of the scroll area`)
      if (sticky) ok(Math.abs(row.gap) <= 1, `${at}: it touches the bottom edge (${Math.round(row.gap)} px)`)
    }
  })
}

/** 21.2b: the row is as high whatever it says, so a click on Play near the 35 % does not move it from under the finger. */
export async function playbackRowStaysCases({ browser, url, check }) {
  const states = await Promise.all(
    [['playing', 'Playing at 0.25×'], ['paused', 'Paused'], ['ended', 'Ended']].map(async ([state, says]) => {
      const heights = {}
      await on(browser, url, check, `21, playback row, ${state}`, SAMPLE, async ({ page }, ok) => {
        const row = page.locator(ROW)
        await row.waitFor({ timeout: PAGE_READY_MS })
        if (state === 'playing') await row.locator('select').selectOption('0.25') // the longest words of the row
        if (state === 'paused') await row.locator('[data-action=replay-toggle]').click()
        if (state === 'ended') await row.locator('input[type=range]').press('End')
        await row.getByText(says, { exact: true }).waitFor()
        for (const percent of [100, 115, 130]) {
          await textSize(page, percent)
          for (const width of [320, 360, 390, 412, 430, 480, 540, 600, 640, 768, 1024]) {
            await page.setViewportSize({ width, height: 800 })
            heights[`${width} px at ${percent} %`] = await row.evaluate((e) => e.offsetHeight)
          }
        }
        ok(await row.getByText(says, { exact: true }).isVisible(), `it still says "${says}" after all sizes`)
      })
      return heights
    })
  )
  const differ = Object.keys(states[0]).filter((size) => new Set(states.map((h) => h[size])).size > 1)
  check(differ.length === 0, `21, playback row: as high while playing, paused and ended (not at: ${differ.map((size) => `${size} ${states.map((h) => h[size]).join('/')}`).join(', ') || 'none'})`)

  await Promise.all(
    [[412, 630, 100], [480, 572, 100], [320, 820, 115]].map(([width, height, percent]) =>
      on(browser, url, check, `21, playback row near the limit, ${width}x${height}, text at ${percent} %`, SAMPLE, async ({ page }, ok) => {
        const button = page.locator('[data-action=replay-toggle]')
        await button.waitFor({ timeout: PAGE_READY_MS })
        await button.click()
        await page.locator(ROW).getByText('Paused', { exact: true }).waitFor()
        await resize(page, width, height, percent)
        await button.scrollIntoViewIfNeeded()
        const top = () => button.evaluate((e) => Math.round(e.getBoundingClientRect().top))
        const before = await top()
        await button.click()
        await page.locator(ROW).getByText(/^Playing/).waitFor()
        await page.waitForTimeout(200) // the row is measured again in the next frame
        const after = await top()
        ok(Math.abs(after - before) <= 1 && after < height, `a click on Play leaves the button where it is (${before} px, then ${after})`)
      })
    )
  )
}

/** 21.2c: the note that comes and goes while a replay is prepared does not move the row either, just under the 35 %. */
export async function playbackNoteCases({ browser, url, check }) {
  const feed = { source: 'replay', replay: { store: 'check', file: 'run_12.csv', notes: [] } }
  await on(browser, url, check, '21, playback row with a note', { feed, word: 'REPLAY' }, async (rig, ok) => {
    const { page } = rig
    const ready = { type: 'replay', file: 'run_12.csv', store: 'check', t0: 0, t1: 60, t: 12, statsFrom: 0, speed: 1, playing: false, ended: false, indexing: false, busy: false, speeds: [0.5, 1, 2], statsPass: 'done', statsReady: 60 }
    rig.replay = ready
    await page.waitForSelector(ROW)
    await resize(page, 390, 844, 100)
    // a window in which the row takes just under 35 % without the note, and more with it
    const height = await page.evaluate((row) => {
      const el = document.querySelector(row)
      return Math.ceil((el.offsetHeight + 3) / 0.35) + innerHeight - el.closest('main').clientHeight
    }, ROW)
    await page.setViewportSize({ width: 390, height })
    const without = await rowOf(page)
    ok((await rowTurns(page, true)) && without.share <= 0.35, `without the note the row is stuck (${Math.round(without.share * 1000) / 10} % of the scroll area)`)
    rig.replay = { ...ready, statsPass: 'running', statsReady: 30 }
    await page.getByText('Preparing numbers for jumps (50 %)', { exact: true }).waitFor()
    await page.waitForTimeout(200) // the row is measured again in the next frame
    const noted = await rowOf(page)
    ok(noted.sticky && noted.share > 0.35, `with the note it stays stuck (${Math.round(noted.share * 1000) / 10} %)`)
  })
}

/** 21.3: the workbench with a recording open on the sample: the sample banner scrolls with it, and comes back above the page afterwards. */
export async function smallWorkbenchCases({ browser, url, check }) {
  await on(browser, url, check, '21, workbench with a recording on the sample, 320x640, text at 130 %', SAMPLE, async (rig, ok) => {
    const { page } = rig
    const banner = page.getByText(/ample recording · .* · not a live robot$/)
    /** Where the one banner stands: 'inside' the workbench, 'above' the main area, or what is wrong. */
    const place = async () => {
      const all = await banner.evaluateAll((els) => els.map((e) => (e.closest('main') ? 'inside' : e.getBoundingClientRect().bottom <= document.querySelector('main').getBoundingClientRect().top + 1 ? 'above' : 'elsewhere')))
      return all.length === 1 ? all[0] : `${all.length} banners`
    }
    await page.waitForSelector(ROW, { timeout: PAGE_READY_MS })
    await rig.openWorkbench()
    ok(await rig.workbenchShows(), 'the workbench opens')
    await resize(page, 320, 640, 130)
    ok((await place()) === 'above', `without a recording the sample banner is above the workbench (${await place()})`)
    await rig.chooseRecording()
    await rig.button('Close the recording').waitFor()
    const height = await page.evaluate(() => document.getElementById('topics').clientHeight)
    ok(height >= WORKBENCH_MIN, `the workbench has at least ${WORKBENCH_MIN} px (${height})`)
    ok((await place()) === 'inside', `with a recording the sample banner scrolls with the workbench (${await place()})`)
    ok(/^The header shows a sample recording · /.test(await banner.first().textContent()), `there it says that it is about the header, not about the open recording (${await banner.first().textContent()})`)
    ok(await page.locator('header').getByText('SAMPLE', { exact: true }).isVisible(), 'the header still says SAMPLE')
    ok(await reachable(banner), 'the sample banner can be read')
    await toolbarIsWhole(page, ok, 5)
    await allReachable(page, ok, 10)
    ok(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), 'no sideways scroll')
    await rig.button('Close the recording').click()
    await rig.button('Close the recording').waitFor({ state: 'detached' })
    ok((await place()) === 'above', `after the recording is closed the sample banner is above the workbench again (${await place()})`)
    ok(/^Sample recording · /.test(await banner.first().textContent()), `and has its own words again (${await banner.first().textContent()})`)
    await rig.chooseRecording()
    await rig.button('Close the recording').waitFor()
    await page.locator('#topics').getByRole('button', { name: 'G1 monitor', exact: true }).click()
    await page.waitForSelector(ROW)
    ok((await place()) === 'above', `on the G1 monitor, left with a recording open, the sample banner is above the page (${await place()})`)
  })
}
