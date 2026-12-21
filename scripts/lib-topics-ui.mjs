// What the page checks (layout and accessibility) share to reach the topic workbench: an MCAP file made with the workbench's own
// test writer, a fake v2 bridge with a long topic list, and pages that open the start screen, the live list or a recording.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { rolldown } from 'rolldown'
import { FakeV2Bridge, attachRoute } from './lib-fake-v2.mjs'
import { PAGE_READY_MS, guardCsp } from './lib-browser.mjs'

export const BRIDGE = 'ws://bridge.test:8765/'

let cached
/** The harness (the workbench's modules plus the CDR writer), an MCAP file of 3 topics, and 40 channels for the fake bridge. */
export async function fixtures() {
  if (cached) return cached
  const b = await rolldown({ input: fileURLToPath(new URL('./topics-harness.ts', import.meta.url)), logLevel: 'silent' })
  const { output } = await b.generate({ format: 'esm' })
  await b.close()
  const T = await import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'))
  const channels = Array.from({ length: 40 }, (_, i) => ({
    id: i + 1,
    topic: i === 0 ? '/a_namespace/with/a_very_long_name/that_does_not_fit_a_phone_screen/joint_states_filtered' : `/robot/part_${String(i).padStart(2, '0')}/state`,
    type: i % 2 ? 'check/X' : 'check/Y',
    schema: T.FIXTURE_SCHEMA,
    rateHz: 5 + i,
  }))
  // the hello of a real read-only bridge (the page's own socket ignores one without limits): the sample's, without its demo mark
  const rb = await rolldown({ input: fileURLToPath(new URL('../src/services/recordedBridge.ts', import.meta.url)), logLevel: 'silent' })
  const rbOut = await rb.generate({ format: 'esm' })
  await rb.close()
  const { parseSample } = await import('data:text/javascript;base64,' + Buffer.from(rbOut.output[0].code).toString('base64'))
  const sample = parseSample(new Uint8Array(gunzipSync(readFileSync(new URL('../dist/demo/g1-sample.rocodemo.gz', import.meta.url)))))
  const hello = { ...JSON.parse(sample.greeting[0]), source: 'sim', readOnly: true }
  delete hello.demo
  cached = { T, hello, mcap: Buffer.from(await T.makeMcap({ count: 300 })), channels }
  return cached
}

async function newPage(browser, width, height, theme = 'dark') {
  const page = await browser.newPage({ viewport: { width, height } })
  page.errors = []
  page.on('pageerror', (e) => page.errors.push(String(e)))
  await guardCsp(page)
  await page.addInitScript(
    ([t]) => {
      try {
        localStorage.setItem('roco.tour.v1', '1')
        localStorage.setItem('roco.ui.v1', JSON.stringify({ theme: t, intros: ['run', 'analyze', 'review'] }))
      } catch {}
    },
    [theme]
  )
  return page
}

/** The start screen: the built page with no bridge and no sample, so the connect screen shows. `theme` is saved before load. */
export async function openStart(browser, url, width, height, theme) {
  const page = await newPage(browser, width, height, theme)
  await page.goto(url.replace('?demo=1', ''))
  await page.waitForSelector('section[aria-labelledby=start-heading]', { timeout: PAGE_READY_MS })
  await page.waitForTimeout(300)
  return page
}

/** The workbench against the fake bridge. Opened from the header at a desktop width, then resized (the button is not on phones). */
export async function openLive(browser, url, width, height, fake, theme) {
  const page = await newPage(browser, 1440, 900, theme)
  await page.routeWebSocket(/^ws:\/\/bridge\.test:8765\//, (ws) => attachRoute(fake, ws))
  await page.goto(url.replace('?demo=1', '?ws=' + encodeURIComponent(BRIDGE)))
  await page.locator('button[data-action=topics]').click({ timeout: PAGE_READY_MS })
  await page.waitForSelector('table tbody tr', { timeout: 10000 })
  if (width !== 1440 || height !== 900) await page.setViewportSize({ width, height })
  await page.waitForTimeout(300)
  return page
}

/** The workbench with a recording chosen on the start screen. */
export async function openRecording(browser, url, width, height, mcap, theme) {
  const page = await openStart(browser, url, width, height, theme)
  await page.locator('input[type=file][accept=".mcap"]').setInputFiles({ name: 'check.mcap', mimeType: 'application/octet-stream', buffer: mcap })
  await page.waitForSelector('table tbody tr', { timeout: 10000 })
  await page.waitForTimeout(300)
  return page
}

/** A fake v2 bridge that the page's own socket also takes for a read-only bridge. */
export const newBridge = async (channels) => new FakeV2Bridge({ protocols: [1, 2], channels, helloExtra: (await fixtures()).hello })

const SEP = '='.repeat(80) + '\n'
/** A topic with every kind of field the inspector shows: numbers, a 64-bit integer, text, a boolean, a long list (folds), a nested message. */
export const STATE_SCHEMA = `float64 x\nfloat64 yaw\nstring label\nbool ok\nint64 big\nfloat64[40] many\ncheck/Sub nested\n${SEP}MSG: check/Sub\nfloat64 a\nfloat64[3] v\n`
/** 70 numbers on one topic, to reach the limit of 64 plotted fields. */
export const WIDE_SCHEMA = Array.from({ length: 70 }, (_, i) => `float64 f${i}`).join('\n') + '\n'
export const STATE_TOPIC = '/insp/state'
export const WIDE_TOPIC = '/insp/wide'
export const stateMessage = (i) => ({ x: i, yaw: i * 0.01, label: 'a,b "q"', ok: true, big: 9007199254740993n, many: Float64Array.from({ length: 40 }, (_, k) => k), nested: { a: 1.5, v: Float64Array.from([1, 2, 3]) } })
export const SAMPLE_STEP_S = 0.05
const BASE_NS = 1000n * 1000000000n
const BASE_NS_FOR_WIDE = 5000n * 1000000000n
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * The workbench on a fake bridge that publishes /insp/state (a message every 50 ms of bridge time, x counting up by 1) and /insp/wide.
 * `publish(n)` sends n more messages of the state topic, paced so the page keeps up; `count` is how many have gone. The clipboard is
 * replaced by a list (`window.__copied`) so the checks can read what a copy button wrote.
 */
export async function openInspecting(browser, url, width, height, theme, { plot = ['x', 'yaw'], first = 3, more = 40 } = {}) {
  const F = await fixtures()
  const chan = (id, topic, schema) => ({ id, topic, type: 'check/State', schema, rateHz: 20 })
  const fake = await newBridge([chan(1, STATE_TOPIC, STATE_SCHEMA), chan(2, WIDE_TOPIC, WIDE_SCHEMA)])
  const page = await openLive(browser, url, width, height, fake, theme)
  await page.evaluate(() => {
    window.__copied = []
    navigator.clipboard.writeText = async (t) => {
      window.__copied.push(t)
    }
  })
  const rig = { page, fake, count: 0 }
  rig.publish = async (n) => {
    for (let k = 0; k < n; k++) {
      const i = rig.count++
      fake.publish(STATE_TOPIC, F.T.encode(STATE_SCHEMA, stateMessage(i)), BASE_NS + BigInt(Math.round(i * SAMPLE_STEP_S * 1000)) * 1000000n)
      await sleep(12)
    }
  }
  await page.locator('#topic-entry').fill(STATE_TOPIC)
  await page.keyboard.press('Escape') // on a narrow screen the suggestion list sits over the button
  await page.getByRole('button', { name: 'Show topic' }).click()
  for (let i = 0; i < 100 && ![...fake.clients].some((c) => c.subs.size > 0); i++) await sleep(30)
  await rig.publish(first)
  await page.locator('[data-value=x]').waitFor({ timeout: 10000 })
  for (const path of plot) await page.getByRole('button', { name: `Plot ${path}`, exact: true }).click()
  await rig.publish(more)
  await sleep(500)
  return rig
}

const sideways = (page) =>
  page.evaluate(() => {
    const off = [...document.querySelectorAll('body *')].filter((e) => e.getClientRects().length > 0 && e.getBoundingClientRect().right > innerWidth + 1 && !e.closest('[class*=overflow-x]') && !e.closest('canvas') && getComputedStyle(e).position !== 'absolute')
    return { page: document.documentElement.scrollWidth > innerWidth, main: (document.querySelector('main')?.scrollWidth ?? 0) > (document.querySelector('main')?.clientWidth ?? 0), first: off[0] ? `${off[0].tagName}.${String(off[0].className).slice(0, 50)}` : '' }
  })

/** check-layout, section 13: the start screen, the workbench's list (live and from a recording), the cold load, and the sample. */
export async function topicsLayoutCases({ browser, url, check }) {
  const F = await fixtures()
  const ROUTES = ['A model file', 'A ROS 2 robot', 'A Unitree robot', 'A recording']

  // a. the start screen: four routes at a phone, a tablet and a desktop width; the ROS 2 card says planned and has no control
  for (const [w, h] of [
    [390, 844],
    [768, 1024],
    [1440, 900],
  ]) {
    const at = `start screen ${w}x${h}`
    const page = await openStart(browser, url, w, h)
    try {
      const m = await page.evaluate(() => {
        const sec = document.querySelector('section[aria-labelledby=start-heading]')
        const ros = sec.querySelector('[data-route=ros2]')
        const r = sec.getBoundingClientRect()
        return {
          names: [...sec.querySelectorAll('h3')].map((e) => e.textContent?.trim()),
          ros: ros?.textContent ?? '',
          rosControls: ros ? ros.querySelectorAll('button,a,input,select,textarea,[role=button],[tabindex]').length : -1,
          inside: r.left >= 0 && r.right <= innerWidth + 1,
        }
      })
      check(JSON.stringify(m.names) === JSON.stringify(ROUTES), `${at}: the four routes (${m.names.join(' | ')})`)
      check(/Planned/.test(m.ros) && /planned/.test(m.ros), `${at}: the ROS 2 card says planned`)
      check(m.rosControls === 0, `${at}: the ROS 2 card has no button, link or field (${m.rosControls})`)
      check(m.inside, `${at}: the section is inside the window`)
      const s = await sideways(page)
      check(!s.page && !s.main && !s.first, `${at}: nothing runs off the side (${s.first})`)
      check(page.errors.length === 0, `${at}: no page errors (${page.errors[0] ?? ''})`)
    } finally {
      await page.close()
    }
  }

  // b. each route does what its card says
  {
    const page = await openStart(browser, url, 1440, 900)
    try {
      await page.getByRole('button', { name: 'Import a model' }).click()
      await page.getByRole('dialog').waitFor({ timeout: PAGE_READY_MS })
      check(true, 'start screen: "Import a model" opens the import dialog')
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      await page.getByRole('button', { name: 'Show the three ways' }).click()
      check(await page.evaluate(() => document.activeElement?.id === 'unitree-heading'), 'start screen: "Show the three ways" moves the focus to the Unitree heading')
      await page.locator('input[type=file][accept=".mcap"]').setInputFiles({ name: 'broken.mcap', mimeType: 'application/octet-stream', buffer: Buffer.from('this is not an mcap file, only some text that is long enough') })
      await page.locator('#topics').waitFor({ timeout: 10000 })
      await page.waitForFunction(() => /could not be read|not an MCAP|is not|cannot|could not/i.test(document.querySelector('#topics')?.innerText ?? ''), null, { timeout: 10000 }).catch(() => {})
      const msg = await page.evaluate(() => document.querySelector('#topics').innerText)
      check(/could not be read|not an MCAP|is not|cannot|could not/i.test(msg), `a file that is not an MCAP is refused in words (${JSON.stringify(msg.slice(0, 160))})`)
      check(page.errors.length === 0, `a broken recording: no page errors (${page.errors[0] ?? ''})`)
      await page.getByRole('button', { name: /G1 monitor/ }).first().click()
      await page.waitForSelector('section[aria-labelledby=start-heading]', { timeout: 10000 })
      check(true, 'the back button returns to the start screen')
    } finally {
      await page.close()
    }
  }

  // c. the list, from a recording and from a live bridge, at three widths
  for (const [w, h] of [
    [390, 844],
    [768, 1024],
    [1440, 900],
  ]) {
    for (const kind of ['recording', 'live']) {
      const at = `topic list from a ${kind}, ${w}x${h}`
      const fake = await newBridge(F.channels)
      const page = kind === 'recording' ? await openRecording(browser, url, w, h, F.mcap) : await openLive(browser, url, w, h, fake)
      try {
        const rows = await page.locator('table tbody tr').count()
        check(rows === (kind === 'recording' ? 3 : 40), `${at}: ${rows} rows`)
        const s = await sideways(page)
        check(!s.page && !s.main && !s.first, `${at}: nothing runs off the side (${s.first})`)
        const cell = await page.evaluate(() => {
          const t = document.querySelector('table')
          const wrap = t.parentElement
          return { wrapInside: wrap.getBoundingClientRect().right <= innerWidth + 1, scrolls: wrap.scrollWidth > wrap.clientWidth }
        })
        check(cell.wrapInside, `${at}: the table's frame is inside the window`)
        await page.locator('#topic-filter').fill(kind === 'recording' ? '/b' : 'part_07')
        await page.waitForTimeout(150)
        check((await page.locator('table tbody tr').count()) === 1, `${at}: the filter narrows the list to one row`)
        await page.locator('#topic-filter').fill('no such topic anywhere')
        await page.waitForTimeout(150)
        check(/No topic matches/.test(await page.locator('#topics').innerText()), `${at}: a filter with no match says so`)
        if (kind === 'live') {
          await page.locator('#topic-filter').fill('part_07')
          await page.waitForTimeout(150)
          await page.getByRole('button', { name: /Show \/robot\/part_07\/state/ }).click()
          await page.waitForTimeout(400)
          const subs = fake.allFrames().filter((f) => f.type === 'subscribe')
          check(subs.length === 1, `${at}: Show sends one subscribe (${subs.length})`)
          check(fake.badFrames().length === 0, `${at}: the page sent only the five message types it may (${fake.badFrames().length} others)`)
          await page.locator('#topic-entry').fill('/not/there/yet')
          await page.getByRole('button', { name: 'Show topic' }).click()
          await page.getByText('Waiting for a publisher').first().waitFor({ timeout: 5000 })
          check(true, `${at}: a topic nobody publishes is kept as waiting`)
        }
        check(page.errors.length === 0, `${at}: no page errors (${page.errors[0] ?? ''})`)
      } finally {
        await page.close()
      }
    }
  }

  // d. cold load: the sample page and the start screen never fetch the workbench; opening it does. The sample opens no socket.
  {
    const CHUNK = /\/assets\/(TopicsSurface|topicWorker)-/
    const watch = async (u, setup) => {
      const page = await newPage(browser, 1440, 900)
      const requests = []
      const sockets = []
      page.on('request', (r) => requests.push(r.url()))
      page.on('websocket', (s) => sockets.push(s.url()))
      await page.goto(u)
      await setup(page)
      return { page, requests, sockets }
    }
    const demo = await watch(url, (p) => p.waitForSelector('section[aria-labelledby=replay-heading]', { timeout: PAGE_READY_MS }))
    try {
      await demo.page.waitForTimeout(800)
      check(!demo.requests.some((r) => CHUNK.test(r)), `cold load of the sample page requests no workbench code (${demo.requests.filter((r) => CHUNK.test(r)).join(' ')})`)
      const before = demo.sockets.length
      await demo.page.locator('button[data-action=topics]').click()
      await demo.page.locator('#topics').waitFor({ timeout: 10000 })
      await demo.page.waitForTimeout(600)
      check(demo.requests.some((r) => /\/assets\/TopicsSurface-/.test(r)), 'opening the workbench requests its code')
      check(!demo.requests.some((r) => /\/assets\/topicWorker-/.test(r)), 'the sample plays, so the workbench starts no worker')
      check(demo.sockets.length === before, `the workbench opens no socket while the sample plays (${demo.sockets.length - before})`)
      check(/sample recording is playing/i.test(await demo.page.locator('#topics').innerText()), 'the workbench says the sample is playing')
      check(demo.page.errors.length === 0, `the sample page and the workbench: no page errors (${demo.page.errors[0] ?? ''})`)
    } finally {
      await demo.page.close()
    }
    const start = await watch(url.replace('?demo=1', ''), (p) => p.waitForSelector('section[aria-labelledby=start-heading]', { timeout: PAGE_READY_MS }))
    try {
      await start.page.waitForTimeout(500)
      check(!start.requests.some((r) => CHUNK.test(r)), `cold load of the start screen requests no workbench code (${start.requests.filter((r) => CHUNK.test(r)).join(' ')})`)
    } finally {
      await start.page.close()
    }
  }
  await topicsInspectorCases({ browser, url, check })
}

/** The inspector and the plot, against a bridge that publishes numbers counting up by 1 every 50 ms of its own clock (check-layout, section 13e). */
export async function topicsInspectorCases({ browser, url, check }) {
  {
    const E = await fixtures()
    const rig = await openInspecting(browser, url, 1440, 900, 'dark')
    const { page, fake } = rig
    const num = (loc, a) => loc.getAttribute(a).then(Number)
    const series = (path) => page.locator(`[data-series="${STATE_TOPIC}|${path}"]`)
    const rad = 180 / Math.PI
    try {
      const last = () => rig.count - 1
      check(rig.count >= 40, `inspector: the bridge published ${rig.count} messages`)
      // the live tree follows the newest message, and says so in the field it shows
      const shown = async () => Number(await page.locator('[data-value=x]').innerText())
      await page.waitForFunction((n) => Number(document.querySelector('[data-value=x]')?.textContent) === n, last(), { timeout: 5000 })
      check((await shown()) === last(), `inspector: the tree shows the newest x (${last()})`)
      const before = last()
      await rig.publish(10)
      await page.waitForFunction((n) => Number(document.querySelector('[data-value=x]')?.textContent) === n, last(), { timeout: 5000 })
      check((await shown()) === last() && last() > before, `inspector: the tree follows new messages (${before} to ${last()})`)

      // a long list folds to its count and range; opening it lists the first 8; a short list is a plain list
      const manyBtn = page.getByRole('button', { name: /^many, 40 items/ })
      check((await manyBtn.count()) === 1 && /40 items, from 0 to 39/.test(await page.locator('section[aria-labelledby=inspector-heading]').innerText()), 'inspector: a list of 40 numbers is folded to "40 items, from 0 to 39"')
      check((await manyBtn.getAttribute('aria-expanded')) === 'false' && (await page.locator('[data-value^="many["]').count()) === 0, 'inspector: a folded list starts closed')
      await manyBtn.click()
      check((await page.locator('[data-value^="many["]').count()) === 8 && /first 8 of 40/.test(await page.locator('section[aria-labelledby=inspector-heading]').innerText()), 'inspector: opening the folded list shows its first 8 items and says there are 40')
      check((await manyBtn.getAttribute('aria-expanded')) === 'true', 'inspector: an open branch says aria-expanded true')
      const nestedBtn = page.getByRole('button', { name: /^nested, 2 fields/ })
      await nestedBtn.click()
      check((await page.locator('[data-value="nested.a"]').innerText()) === '1.5' && (await page.getByRole('button', { name: /^nested\.v, 3 items/ }).count()) === 1, 'inspector: a nested message opens to its fields, and a short list inside it stays a list of 3')

      // copy: exactly the value, whole
      const copied = () => page.evaluate(() => window.__copied.at(-1))
      await page.getByRole('button', { name: 'Copy value of x', exact: true }).click()
      check((await copied()) === String(last()) && (await copied()) === String(await shown()), `inspector: Copy value of x puts the number shown on the clipboard (${await copied()})`)
      await page.getByRole('button', { name: 'Copy value of big', exact: true }).click()
      check((await copied()) === '9007199254740993', `inspector: a 64-bit integer is copied whole (${await copied()})`)
      await page.getByRole('button', { name: 'Copy value of label', exact: true }).click()
      check((await copied()) === 'a,b "q"', `inspector: text is copied as it is, with its comma and quotes (${await copied()})`)
      await page.getByRole('button', { name: /^Copy ros2 topic echo for / }).click()
      check((await copied()) === E.T.echoCommand(STATE_TOPIC) && (await copied()) === 'ros2 topic echo /insp/state', `inspector: Copy ros2 topic echo puts the command on the clipboard (${await copied()})`)
      check(/Copied the command/.test(await page.locator('section[aria-labelledby=inspector-heading] [role=status]').innerText()), 'inspector: a copy is said in words')

      // plotting: numbers and booleans are offered, text is not; a click adds a series; the button then says Plotted
      check((await page.getByRole('button', { name: 'Plot label', exact: true }).count()) === 0 && (await page.getByRole('button', { name: 'Plot nested.a', exact: true }).count()) === 1, 'plot: text is not offered for plotting, a number is')
      check((await page.getByRole('button', { name: 'Plot ok', exact: true }).count()) === 1, 'plot: a boolean is offered (it plots as 0 and 1)')
      check((await page.locator('li[data-series]').count()) === 2 && (await page.getByRole('button', { name: 'Plotted x', exact: true }).isDisabled()), 'plot: x and yaw were added by a click each, and x now says Plotted')
      await page.getByRole('button', { name: 'Plot nested.a', exact: true }).click()
      await page.waitForTimeout(300)
      check((await page.locator('li[data-series]').count()) === 3 && (await series('nested.a').count()) === 1, `plot: a click on a nested number adds a third series (${await page.locator('li[data-series]').count()})`)
      await page.getByRole('button', { name: /^Remove .*nested\.a/ }).click()
      await page.waitForTimeout(300)
      check((await page.locator('li[data-series]').count()) === 2, `plot: Remove takes the series away (${await page.locator('li[data-series]').count()})`)

      // the plotted values, as drawn, against numbers worked out by hand (x counts up by 1 every 0.05 s)
      const xs = series('x').locator('[data-latest]')
      check((await num(xs, 'data-latest')) === last(), `plot: the raw series ends at the newest x (${await xs.getAttribute('data-latest')})`)
      check((await num(xs, 'data-min')) <= last() - 40 && (await num(xs, 'data-max')) === last(), 'plot: its range runs from the first plotted point to the newest')
      await series('x').locator('select').selectOption('rate')
      await page.waitForTimeout(200)
      check(Math.abs((await num(xs, 'data-latest')) - 20) < 1e-5, `plot: rate of change of x is 20 per second (${await xs.getAttribute('data-latest')})`)
      await series('x').locator('select').selectOption('average')
      await page.waitForTimeout(200)
      check(Math.abs((await num(xs, 'data-latest')) - (last() - 2)) < 1e-9, `plot: the moving average of 5 ends 2 below the newest x (${await xs.getAttribute('data-latest')}, newest ${last()})`)
      await series('x').locator('select').selectOption('raw')
      const ys = series('yaw').locator('[data-latest]')
      check((await series('yaw').locator('input[type=checkbox]').isChecked()), 'plot: a field named yaw starts in degrees')
      const inDeg = await num(ys, 'data-latest')
      await series('yaw').locator('input[type=checkbox]').uncheck()
      await page.waitForTimeout(200)
      const inRad = await num(ys, 'data-latest')
      check(Math.abs(inRad - last() * 0.01) < 1e-9 && Math.abs(inDeg / inRad - rad) < 1e-9, `plot: the degrees switch changes the numbers by 180/π (${inRad} rad, ${inDeg} deg)`)
      await series('yaw').locator('input[type=checkbox]').check()
      check(!(await series('x').locator('input[type=checkbox]').isChecked()), 'plot: x is not taken for an angle')

      // pause holds the window while the rings keep filling; the slider looks back; resume follows again
      const heldBefore = await num(xs, 'data-held')
      const win = async () => ({ latest: await xs.getAttribute('data-latest'), min: await xs.getAttribute('data-min'), pts: await xs.getAttribute('data-points') })
      await page.getByRole('button', { name: 'Pause', exact: true }).click()
      const frozen = await win()
      await rig.publish(20)
      await page.waitForTimeout(400)
      const after = await win()
      const heldAfter = await num(xs, 'data-held')
      check(JSON.stringify(frozen) === JSON.stringify(after), `pause: the window stays the same while 20 more messages arrive (${JSON.stringify(after)})`)
      check(heldAfter >= heldBefore + 15, `pause: the ring kept filling (${heldBefore} to ${heldAfter} points held)`)
      const slider = page.locator('input[type=range]')
      check((await slider.count()) === 1 && /^[0-9.]+ seconds before/.test((await slider.getAttribute('aria-valuetext')) ?? ''), 'pause: a slider to look back appears, with its value in words')
      await slider.fill('1')
      await page.waitForTimeout(200)
      const back = Number(frozen.latest) - (await num(xs, 'data-latest'))
      check(back === 20 || back === 21, `pause: looking back 1 s shows the x from 20 messages earlier (21 when the point sits a hair past the edge): ${back} earlier`)
      await page.getByRole('button', { name: 'Resume', exact: true }).click()
      await page.waitForTimeout(300)
      check((await num(xs, 'data-latest')) === last() && (await slider.count()) === 0, 'pause: Resume follows the newest point again')
      await page.locator('section[aria-labelledby=plot-heading] select').first().selectOption('5')
      await page.waitForTimeout(200)
      check((await num(xs, 'data-points')) <= 5 / SAMPLE_STEP_S + 2, `plot: a 5 s window holds at most 101 points (${await xs.getAttribute('data-points')})`)
      await page.locator('section[aria-labelledby=plot-heading] select').first().selectOption('10')

      // CSV: the plotted columns, with a header, and the numbers as drawn
      await page.getByRole('button', { name: 'Pause', exact: true }).click()
      const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()])
      const text = readFileSync(await dl.path(), 'utf8')
      const lines = text.trimEnd().split('\n')
      check(/^roco_fields_\d{8}_\d{4}\.csv$/.test(dl.suggestedFilename()), `csv: the file name (${dl.suggestedFilename()})`)
      check(lines[0] === 't,t_rel_s,/insp/state x,"/insp/state yaw, deg"', `csv: the header names the time columns and both series (${lines[0]})`)
      const cells = lines.at(-1).split(',')
      check(lines.length > 60 && cells.length === 4, `csv: a row for every point in the window, four cells each (${lines.length} lines)`)
      check(Number(cells[2]) === last() && Math.abs(Number(cells[3]) - last() * 0.01 * rad) < 1e-9, `csv: the last row holds the newest x and its yaw in degrees (${cells.slice(2).join(' | ')})`)
      check(Math.abs(Number(cells[1]) - 10) < 0.2, `csv: the time since the window start ends at the window's 10 s (${cells[1]})`)
      await page.getByRole('button', { name: 'Resume', exact: true }).click()

      check(fake.badFrames().length === 0, `inspector and plot: the page sent only the five message types it may (${fake.badFrames().length} others)`)
      check(page.errors.length === 0, `inspector and plot: no page errors (${page.errors[0] ?? ''})`)

      // the 65th field is refused with a note; a removed one frees its place
      await page.locator('#topic-entry').fill(WIDE_TOPIC)
      await page.getByRole('button', { name: 'Show topic' }).click()
      for (let i = 0; i < 100 && ![...fake.clients].some((c) => c.subs.size > 1); i++) await sleep(30)
      const wideMsg = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`f${i}`, i]))
      for (let k = 0; k < 3; k++) {
        fake.publish(WIDE_TOPIC, E.T.encode(WIDE_SCHEMA, wideMsg), BASE_NS_FOR_WIDE + BigInt(k) * 50000000n)
        await sleep(30)
      }
      await page.locator('select').filter({ hasText: WIDE_TOPIC }).first().selectOption(WIDE_TOPIC)
      await page.locator('[data-value=f69]').waitFor({ timeout: 10000 })
      await page.locator('li[data-series]').first().waitFor()
      await page.evaluate(() => {
        for (let i = 0; i < 70; i++) document.querySelector(`button[aria-label="Plot f${i}"]`)?.click()
      })
      await page.waitForTimeout(600)
      const total = await page.locator('li[data-series]').count()
      const noteText = await page.locator('[role=status]').filter({ hasText: 'plotted already' }).first().innerText().catch(() => '')
      check(total === 64, `plot: no more than 64 series (${total})`)
      check(/64 fields are plotted already/.test(noteText), `plot: the 65th is refused with a note (${JSON.stringify(noteText)})`)
      check((await page.locator(`li[data-series="${WIDE_TOPIC}|f69"]`).count()) === 0, 'plot: the refused field has no series')
      await page.getByRole('button', { name: /^Remove \/insp\/wide f0/ }).click()
      await page.waitForTimeout(300)
      check((await page.locator('li[data-series]').count()) === 63, `plot: Remove frees a place (${await page.locator('li[data-series]').count()} series)`)
      check(page.errors.length === 0, `64 series: no page errors (${page.errors[0] ?? ''})`)
    } finally {
      await page.close()
    }
    for (const [w, h] of [
      [390, 844],
      [768, 1024],
      [1440, 900],
    ]) {
      const r = await openInspecting(browser, url, w, h, 'dark')
      try {
        await r.page.getByRole('button', { name: /^many, 40 items/ }).click()
        const s = await sideways(r.page)
        check(!s.page && !s.main && !s.first, `inspector and plot, ${w}x${h}: nothing runs off the side (${s.first})`)
        const inside = await r.page.evaluate(() => [...document.querySelectorAll('li[data-series] canvas')].every((c) => c.getBoundingClientRect().right <= innerWidth + 1 && c.getBoundingClientRect().width > 100))
        check(inside, `inspector and plot, ${w}x${h}: every plot is inside the window and wider than 100 px`)
        check(r.page.errors.length === 0, `inspector and plot, ${w}x${h}: no page errors (${r.page.errors[0] ?? ''})`)
      } finally {
        await r.page.close()
      }
    }
  }
}

/**
 * check-layout: saved layouts of the workbench. Saving, reloading and applying give the same topics, series, window and options;
 * an export is the saved layout; a bad file changes nothing; applying keeps what the layout shares with the screen; the built-in
 * choice goes back to the G1 monitor and leaves no topic socket; nothing runs off the side at a phone, a tablet and a desktop.
 */
export async function topicsSavedLayoutCases({ browser, url, check }) {
  const F = await fixtures()
  const T = F.T
  const STORE = 'roco.layouts.v1'
  const rig = await openInspecting(browser, url, 1440, 900, 'dark')
  const { page, fake } = rig
  const menu = page.locator('section', { has: page.getByRole('heading', { name: /^Layouts for/ }) })
  const btn = (name) => page.getByRole('button', { name, exact: true })
  const pick = page.getByRole('combobox', { name: 'Layout', exact: true })
  const winSel = page.locator('label', { hasText: /^Window/ }).locator('select')
  const showAs = (li) => page.locator(li).locator('label', { hasText: /^Show as/ }).locator('select')
  const degr = (li) => page.locator(li).locator('label', { hasText: /Radians shown as degrees/ }).locator('input')
  const say = () => menu.getByRole('status').innerText({ timeout: 3000 }).catch(() => '')
  const stored = () => page.evaluate((k) => localStorage.getItem(k), STORE)
  const series = () => page.locator('li[data-series]').evaluateAll((els) => els.map((e) => e.getAttribute('data-series')))
  const live = () => fake.clients.filter((c) => c.welcomed && !c.closed)
  const subs = () => live().flatMap((c) => [...c.subs.values()].map((s) => s.channel)).sort()
  const settle = (ms = 700) => sleep(ms)
  const importFile = (name, text) => page.locator('input[type=file][accept*=json]').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(text) })
  const reopen = async () => {
    await page.reload()
    await page.locator('button[data-action=topics]').click({ timeout: PAGE_READY_MS })
    await page.waitForSelector('table tbody tr', { timeout: 10000 })
    await sleep(300)
  }
  const mk = (name, key, over = {}) => ({ version: 1, robotKey: key, name, panels: [], shown: [], ...over })
  try {
    check((await menu.count()) === 1 && (await pick.count()) === 1, 'layouts: the menu shows in the live view')
    check((await pick.locator('option').first().innerText()) === 'G1 monitor (built in)', 'layouts: the first choice is the built-in G1 monitor')
    check((await stored()) === null, 'layouts: nothing is stored before a layout is saved')

    // a. save: window 30 s, the first field as rate of change
    await winSel.selectOption('30')
    await showAs('li[data-series="/insp/state|x"]').selectOption('rate')
    check(JSON.stringify(await series()) === JSON.stringify([`${STATE_TOPIC}|x`, `${STATE_TOPIC}|yaw`]), `layouts: before saving, two fields are plotted (${await series()})`)
    await page.getByLabel('Layout name').fill('Walk')
    await page.getByLabel('Layout name').press('Enter')
    check(/Saved Walk/.test(await say()), `layouts: Enter in the name box saves (${await say()})`)
    const raw1 = await stored()
    const all1 = JSON.parse(raw1)
    const key = Object.keys(all1)[0]
    check(Object.keys(all1).length === 1 && all1[key].length === 1 && all1[key][0].name === 'Walk', `layouts: one layout is stored under the robot's key`)
    const lay = all1[key][0]
    const plot = lay.panels.find((p) => p.kind === 'plot')
    check(T.validateLayout(JSON.stringify(lay), key).ok, 'layouts: what is stored is a good layout')
    check(plot?.window === 30 && plot.fields.length === 2 && plot.fields[0].mode === 'rate' && plot.fields[1].mode === 'raw' && plot.fields[1].degrees === true, 'layouts: the stored layout holds the window, both fields, and how each is drawn (yaw is an angle, so in degrees)')
    check(lay.shown.length === 1 && lay.shown[0].topic === STATE_TOPIC && lay.shown[0].maxHz === 50 && lay.panels.some((p) => p.kind === 'inspector' && p.topic === STATE_TOPIC), 'layouts: the stored layout holds the shown topic with its rate, and the inspector\'s topic')
    check((await pick.inputValue()) === 'Walk', 'layouts: after saving, the new layout is the one chosen')

    // b. export is the saved layout
    {
      const [dl] = await Promise.all([page.waitForEvent('download'), btn('Export').click()])
      const text = readFileSync(await dl.path(), 'utf8')
      const back = T.validateLayout(text, key)
      check(/^roco_layout_Walk_\d{8}_\d{4}\.json$/.test(dl.suggestedFilename()), `layouts: the export is named for the layout and the time (${dl.suggestedFilename()})`)
      check(back.ok && JSON.stringify(back.layout) === JSON.stringify(lay), 'layouts: the exported file is a good layout, equal to the one saved')
      check(/Exported Walk/.test(await say()), 'layouts: the export says so')
      fake.exported = text
    }

    // c. reload, apply: the same topic, series, window and options come back
    await reopen()
    check((await series()).length === 0 && (await winSel.count()) === 0, 'layouts: after a reload nothing is shown or plotted')
    check((await pick.locator('option').allInnerTexts()).join('|') === 'G1 monitor (built in)|Walk', 'layouts: after a reload the saved layout is listed')
    await pick.selectOption('Walk')
    await btn('Apply').click()
    await page.locator('li[data-series]').first().waitFor({ timeout: 5000 })
    await rig.publish(20)
    await settle()
    check(JSON.stringify(await series()) === JSON.stringify([`${STATE_TOPIC}|x`, `${STATE_TOPIC}|yaw`]), `layouts: applying plots the same fields in the same order (${await series()})`)
    check((await winSel.inputValue()) === '30', 'layouts: applying sets the window to 30 s')
    check((await showAs('li[data-series="/insp/state|x"]').inputValue()) === 'rate' && (await showAs('li[data-series="/insp/state|yaw"]').inputValue()) === 'raw', 'layouts: applying sets how each field is drawn')
    check((await degr('li[data-series="/insp/state|yaw"]').isChecked()) && !(await degr('li[data-series="/insp/state|x"]').isChecked()), 'layouts: applying sets the degrees switch of each field')
    check(JSON.stringify(subs()) === '[1]', `layouts: applying subscribes to the shown topic only (${subs()})`)
    check(live().flatMap((c) => [...c.subs.values()]).every((x) => x.maxHz === 50), 'layouts: the subscription has the saved rate')
    check(/Applied Walk/.test(await say()), 'layouts: applying says so')
    {
      // the same sentence again must change the text, or a screen reader does not say it twice
      const t1 = await menu.getByRole('status').textContent()
      await btn('Apply').click()
      await settle(200)
      const t2 = await menu.getByRole('status').textContent()
      check(t1 !== t2 && /Applied Walk/.test(t2 ?? ''), 'layouts: applying again changes the status text, so it is announced again')
    }
    check((await page.locator('section[aria-labelledby=inspector-heading]').count()) === 1, 'layouts: the inspector shows the saved topic')

    // d. delete, then import the exported file: the store is what it was
    await btn('Delete').click()
    check(await pick.evaluate((el) => el === document.activeElement), 'layouts: after a delete, focus is on the layout list, not lost')
    check(/Deleted Walk/.test(await say()) && (await pick.locator('option').allInnerTexts()).join('|') === 'G1 monitor (built in)', 'layouts: delete removes it from the list')
    check(JSON.parse(await stored())[key].length === 0, 'layouts: delete leaves an empty list for the robot')
    check((await btn('Delete').isDisabled()) && (await btn('Export').isDisabled()), 'layouts: with the built-in choice, Delete and Export are off')
    await importFile('walk.json', fake.exported)
    await page.waitForFunction(() => /Imported Walk/.test(document.body.innerText), null, { timeout: 5000 }).catch(() => {})
    check((await stored()) === raw1, 'layouts: delete then import gives back exactly the stored text from before')
    check((await pick.inputValue()) === 'Walk', 'layouts: the imported layout is the one chosen')

    // d2. the chosen layout is deleted behind the page's back (another tab): Apply stays here and says so
    {
      await page.evaluate(([k, r]) => localStorage.setItem(k, JSON.stringify({ [r]: [] })), [STORE, key])
      await btn('Apply').click()
      await settle(300)
      const m = await say()
      check(/not saved any more/.test(m), `layouts: Apply on a layout that is gone says so (${m})`)
      check((await menu.count()) === 1 && (await pick.inputValue()) === '', 'layouts: and stays in the workbench, with the list reset to the built-in choice')
      await importFile('walk.json', fake.exported)
      await page.waitForFunction(() => /Imported Walk/.test(document.body.innerText), null, { timeout: 5000 }).catch(() => {})
      check((await stored()) === raw1, 'layouts: the layout can be imported again afterwards')
    }

    // e. a file that is not good changes nothing, and says why
    {
      await page.evaluate(() => {
        window.__texts = 0
        const o = File.prototype.text
        File.prototype.text = function () {
          window.__texts++
          return o.call(this)
        }
      })
      const before = await stored()
      const good = JSON.parse(fake.exported)
      const bad = [
        ['a file of 256 kB and a byte', 'big.json', JSON.stringify(good) + ' '.repeat(256 * 1024 + 1), /larger than 256 kB/, true],
        ['markup in the name', 'x.json', JSON.stringify({ ...good, name: '<img src=x onerror=window.__pwn=1>' }), /angle bracket/, false],
        ['a layout of another robot', 'o.json', JSON.stringify({ ...good, robotKey: 'someone_else' }), /another robot/, false],
        ['an unknown key', 'k.json', JSON.stringify({ ...good, extra: 1 }), /not a ROCO layout/, false],
        ['broken JSON', 'j.json', '{"version": 1,', /not valid JSON/, false],
        ['65 shown topics', 's.json', JSON.stringify({ ...good, shown: Array.from({ length: 65 }, (_, i) => ({ topic: `/t${i}`, maxHz: 5 })) }), /shows more than 64 topics/, false],
      ]
      for (const [what, name, text, say1, skipRead] of bad) {
        const reads = await page.evaluate(() => window.__texts)
        await importFile(name, text)
        await page.waitForFunction((re) => new RegExp(re).test(document.body.innerText), say1.source, { timeout: 5000 }).catch(() => {})
        check((await stored()) === before, `layouts: ${what} is refused and the stored text is byte-identical`)
        check(!(await say()).includes('<') && !(await say()).includes('onerror'), `layouts: the message for ${what} repeats nothing of the file`)
        if (skipRead) check((await page.evaluate(() => window.__texts)) === reads, 'layouts: a file over 256 kB is refused by its size, without being read')
      }
      check((await page.evaluate(() => window.__pwn)) === undefined, 'layouts: a name with markup did nothing')
      check((await pick.locator('option').allInnerTexts()).join('|') === 'G1 monitor (built in)|Walk', 'layouts: after the refusals the list is unchanged')
    }

    // f. apply keeps what the layout shares with the screen, and takes away the rest
    {
      const wide = [STATE_TOPIC, WIDE_TOPIC]
      const shared = mk('Shared', key, { shown: [{ topic: STATE_TOPIC, maxHz: 50 }, { topic: WIDE_TOPIC, maxHz: 10 }], panels: [{ kind: 'plot', window: 10, fields: [{ topic: STATE_TOPIC, path: 'x', mode: 'raw', degrees: false }] }] })
      const only = mk('Only wide', key, { shown: [{ topic: WIDE_TOPIC, maxHz: 10 }], panels: [] })
      for (const l of [shared, only]) {
        await importFile(`${l.name}.json`, T.layoutToJson(l))
        await page.waitForFunction((n) => new RegExp('Imported ' + n).test(document.body.innerText), l.name, { timeout: 5000 }).catch(() => {})
      }
      await pick.selectOption('Walk')
      await btn('Apply').click()
      await settle()
      await rig.publish(10)
      const heldNow = async () => ((await page.locator('li[data-series="/insp/state|x"] [data-held]').count()) ? Number(await page.locator('li[data-series="/insp/state|x"] [data-held]').getAttribute('data-held')) : -1)
      const held = await heldNow()
      const from = fake.allFrames().length
      await pick.selectOption('Shared')
      await btn('Apply').click()
      await settle()
      const sent = fake.allFrames().slice(from).filter((f) => f.type)
      check(sent.map((f) => f.type).join() === 'subscribe' && sent[0].json.subscriptions.length === 1 && sent[0].json.subscriptions[0].channel === 2 && sent[0].json.subscriptions[0].maxHz === 10, `layouts: applying with one topic in common subscribes only the new one, and does not unsubscribe (${sent.map((f) => f.type)})`)
      check(JSON.stringify(subs()) === JSON.stringify([1, 2]), `layouts: both topics are subscribed (${subs()})`)
      const held2 = await heldNow()
      check(held2 >= held && held > 0, `layouts: the shared field keeps its points (${held} then ${held2})`)
      check(JSON.stringify(await series()) === JSON.stringify([`${STATE_TOPIC}|x`]), `layouts: the field the layout does not plot is removed (${await series()})`)
      check((await winSel.inputValue()) === '10', 'layouts: the window follows the applied layout')
      const from2 = fake.allFrames().length
      await btn('Apply').click()
      await settle(400)
      check(fake.allFrames().slice(from2).filter((f) => f.type).length === 0, 'layouts: applying the same layout again sends nothing')
      await pick.selectOption('Only wide')
      await btn('Apply').click()
      await settle()
      check(JSON.stringify(subs()) === '[2]' && (await series()).length === 0 && (await page.locator('li[data-series]').count()) === 0, `layouts: a layout that shows only the other topic hides this one and its plot (${subs()})`)
      check((await winSel.count()) === 0, 'layouts: with nothing plotted the plot shows no window control')
      // a shared topic that the layout wants at another rate is resubscribed alone, and its plot keeps its points
      {
        const slow = mk('Slow', key, { shown: [{ topic: STATE_TOPIC, maxHz: 5 }], panels: [{ kind: 'plot', window: 10, fields: [{ topic: STATE_TOPIC, path: 'x', mode: 'raw', degrees: false }] }] })
        await importFile('slow.json', T.layoutToJson(slow))
        await page.waitForFunction(() => /Imported Slow/.test(document.body.innerText), null, { timeout: 5000 }).catch(() => {})
        await pick.selectOption('Walk')
        await btn('Apply').click()
        await settle()
        await rig.publish(10)
        const heldA = await heldNow()
        const from3 = fake.allFrames().length
        await pick.selectOption('Slow')
        await btn('Apply').click()
        await settle()
        const sent3 = fake.allFrames().slice(from3).filter((f) => f.type)
        const chans = sent3.flatMap((f) => (f.type === 'subscribe' ? f.json.subscriptions.map((x) => x.channel) : []))
        check(sent3.every((f) => f.type === 'subscribe' || f.type === 'unsubscribe') && chans.length === 1 && chans[0] === 1, `layouts: a topic shown at another rate is resubscribed, and no other (${sent3.map((f) => f.type)}, channels ${chans})`)
        check(live().flatMap((c) => [...c.subs.values()]).some((x) => x.channel === 1 && x.maxHz === 5), 'layouts: the subscription now has the rate of the applied layout')
        check(heldA > 0 && (await heldNow()) >= heldA, `layouts: the plot keeps its points through the new rate (${heldA} then ${await heldNow()})`)
      }
      check(fake.badFrames().length === 0, `layouts: the page sent only the five message types it may (${fake.badFrames().length} others)`)
      check(wide.length === 2, 'layouts: (two topics in the fake)')
    }

    // g. a topic the bridge does not list shows as waiting, and resumes when it appears
    {
      const l = mk('Later', key, { shown: [{ topic: '/not/there/yet', maxHz: 5 }, { topic: STATE_TOPIC, maxHz: 50 }], panels: [] })
      await importFile('later.json', T.layoutToJson(l))
      await page.waitForFunction(() => /Imported Later/.test(document.body.innerText), null, { timeout: 5000 }).catch(() => {})
      await btn('Apply').click()
      await page.getByText('Waiting for a publisher').first().waitFor({ timeout: 5000 })
      check(true, 'layouts: a topic the bridge does not list is kept as waiting')
      const chan = { id: 9, topic: '/not/there/yet', type: 'check/State', schema: STATE_SCHEMA, rateHz: 20 }
      fake.advertise([chan])
      await settle(900)
      check(subs().includes(9) && (await page.getByText('Waiting for a publisher').count()) === 0, `layouts: when the topic appears it is subscribed (${subs()})`)
      check(live().flatMap((c) => [...c.subs.values()]).some((x) => x.channel === 9 && x.maxHz === 5), 'layouts: it is subscribed at the saved rate')
    }

    // h. the built-in choice is the G1 monitor, and the topic socket is closed
    {
      check(live().length === 1, `layouts: one topic socket is open before leaving (${live().length})`)
      await pick.selectOption({ index: 0 })
      await btn('Apply').click()
      await page.waitForSelector('#topics', { state: 'detached', timeout: 10000 })
      await settle(500)
      check((await page.locator('button[data-action=topics]').count()) === 1, 'layouts: the built-in choice goes back to the G1 monitor')
      check(live().length === 0, `layouts: no topic socket is left open (${live().length})`)
      check(page.errors.length === 0, `layouts: no page errors (${page.errors[0] ?? ''})`)
    }
  } finally {
    await page.close()
  }

  // i. a stored value that cannot be read is not overwritten
  {
    const r = await openInspecting(browser, url, 1440, 900, 'dark', { plot: ['x'], more: 5 })
    try {
      await r.page.evaluate((k) => localStorage.setItem(k, 'not json'), STORE)
      await r.page.reload()
      await r.page.locator('button[data-action=topics]').click({ timeout: PAGE_READY_MS })
      await r.page.waitForSelector('table tbody tr', { timeout: 10000 })
      await r.page.getByLabel('Layout name').fill('A')
      await r.page.getByRole('button', { name: 'Save as…', exact: true }).click()
      const m = await r.page.locator('section', { has: r.page.getByRole('heading', { name: /^Layouts for/ }) }).getByRole('status').innerText()
      check(/could not be read/.test(m), `layouts: a stored value that cannot be read says so on a save (${m})`)
      check((await r.page.evaluate((k) => localStorage.getItem(k), STORE)) === 'not json', 'layouts: and it is left as it was')
      check(r.page.errors.length === 0, `layouts: unreadable store, no page errors (${r.page.errors[0] ?? ''})`)
    } finally {
      await r.page.close()
    }
  }

  // j. nothing runs off the side
  for (const [w, h] of [
    [390, 844],
    [768, 1024],
    [1440, 900],
  ]) {
    const r = await openInspecting(browser, url, w, h, 'dark', { plot: ['x'], more: 5 })
    try {
      await r.page.getByLabel('Layout name').fill('A layout with a rather long name to see it wrap in the box')
      await r.page.getByRole('button', { name: 'Save as…', exact: true }).click()
      await sleep(200)
      const s = await sideways(r.page)
      check(!s.page && !s.main && !s.first, `layouts, ${w}x${h}: nothing runs off the side (${s.first})`)
      const inside = await r.page.evaluate(() => {
        const h2 = [...document.querySelectorAll('h2')].find((e) => /^Layouts for/.test(e.textContent ?? ''))
        const sec = h2?.closest('section')
        const b = sec?.getBoundingClientRect()
        return !!b && b.left >= 0 && b.right <= innerWidth + 1 && [...sec.querySelectorAll('button,select,input')].every((e) => e.getBoundingClientRect().right <= innerWidth + 1)
      })
      check(inside, `layouts, ${w}x${h}: the menu and its controls are inside the window`)
      check(r.page.errors.length === 0, `layouts, ${w}x${h}: no page errors (${r.page.errors[0] ?? ''})`)
    } finally {
      await r.page.close()
    }
  }
}

/**
 * check-a11y, section 7: axe on the start screen, the live list and the recording's list in all three themes at 320, 768 and 1600 px;
 * the keyboard walk on each (every stop named, on screen, uncovered and marked); and the topic-name box as a combobox.
 */
export async function topicsA11yCases({ browser, url, check, axeSource, tags, stopOf }) {
  const F = await fixtures()
  const axeOn = (page) =>
    page.evaluate((t) => axe.run(document, { runOnly: { type: 'tag', values: t } }).then((r) => r.violations.map((v) => `${v.id} on ${v.nodes[0]?.target?.join(' ')}: ${v.nodes[0]?.failureSummary?.split('\n').slice(1, 2).join(' ').trim() ?? ''}`)), tags)
  const KINDS = {
    start: (w, h, theme) => openStart(browser, url, w, h, theme),
    live: async (w, h, theme) => openLive(browser, url, w, h, await newBridge(F.channels), theme),
    recording: (w, h, theme) => openRecording(browser, url, w, h, F.mcap, theme),
    // a topic shown, its tree open, two fields plotted: the inspector and the plot
    inspecting: async (w, h, theme) => {
      const rig = await openInspecting(browser, url, w, h, theme, { more: 20 })
      await rig.page.getByRole('button', { name: /^many, 40 items/ }).click()
      return rig.page
    },
    // the layout menu with one layout saved, so Export and Delete are on
    layouts: async (w, h, theme) => {
      const rig = await openInspecting(browser, url, w, h, theme, { plot: ['x'], more: 5 })
      await rig.page.getByLabel('Layout name').fill('Walk')
      await rig.page.getByRole('button', { name: 'Save as…', exact: true }).click()
      await rig.page.getByRole('status').filter({ hasText: 'Saved Walk' }).waitFor({ timeout: 5000 })
      return rig.page
    },
  }
  let runs = 0
  for (const theme of ['dark', 'light', 'contrast']) {
    for (const [w, h] of [
      [320, 700],
      [768, 900],
      [1600, 900],
    ]) {
      for (const [kind, make] of Object.entries(KINDS)) {
        const at = `${kind}, ${theme} ${w}px`
        const page = await make(w, h, theme)
        try {
          await page.evaluate(axeSource)
          runs++
          for (const v of await axeOn(page)) check(false, `${at}: axe ${v}`)
          check(page.errors.length === 0, `${at}: no page errors (${page.errors[0] ?? ''})`)
        } finally {
          await page.close()
        }
      }
    }
  }
  check(runs === 45, `axe ran ${runs} times on the start screen, the topic list, the inspector with its plot and the layout menu`)

  // the keyboard: Tab from the top of the surface; each stop has a name, is on screen, is not covered and shows a focus mark
  for (const [kind, make] of Object.entries(KINDS)) {
    const page = await make(1366, 768, 'dark')
    try {
      await page.evaluate(() => (document.querySelector('#topics') ?? document.querySelector('section[aria-labelledby=start-heading]'))?.setAttribute('tabindex', '-1'))
      await page.evaluate(() => (document.querySelector('#topics') ?? document.querySelector('section[aria-labelledby=start-heading]'))?.focus())
      const stops = []
      for (let i = 0; i < 80; i++) {
        await page.keyboard.press('Tab')
        const s = await page.evaluate(stopOf)
        if (s === null) break
        stops.push(s)
      }
      check(stops.length >= 6, `keyboard, ${kind}: Tab reaches the controls (${stops.length} stops)`)
      for (const s of stops) {
        check(s.named, `keyboard, ${kind}: ${s.what} has a name`)
        check(s.sized && s.inView, `keyboard, ${kind}: ${s.what} is on screen when focused`)
        check(!s.covered, `keyboard, ${kind}: ${s.what} is not covered by another element when focused`)
        check(s.mark, `keyboard, ${kind}: ${s.what} shows a focus mark`)
      }
      if (kind === 'inspecting') {
        check(stops.some((s) => /Copy value of x/.test(s.what)) && stops.some((s) => /Export CSV|Pause/.test(s.what)), 'keyboard, inspecting: the copy buttons and the plot controls are reached')
      }
      if (kind === 'layouts') {
        for (const name of ['Apply', 'Save as', 'Export', 'Import']) check(stops.some((s) => s.what.includes(name)), `keyboard, layouts: ${name} is reached`)
        check(stops.some((s) => s.what.startsWith('select') && s.what.includes('G1 monitor (built in)')) && stops.some((s) => /Layout name/.test(s.what)), 'keyboard, layouts: the layout list and the name box are reached')
      }
      if (kind === 'live') {
        check(stops.some((s) => s.what.includes('#topic-entry')), 'keyboard, live: the topic-name box is reached')
        check(stops.some((s) => s.what.includes('#field-search')), 'keyboard, live: the field search is reached')
        check(stops.some((s) => s.what.includes('#topic-filter')), 'keyboard, live: the topic filter is reached')
      }
    } finally {
      await page.close()
    }
  }

  // the topic-name box is a combobox: typing lists matches, the arrows move through them, Enter takes one, Escape closes
  {
    const fake = await newBridge(F.channels)
    const page = await openLive(browser, url, 1366, 768, fake, 'dark')
    try {
      const box = page.locator('#topic-entry')
      await box.fill('/robot/part_0')
      const open = await page.evaluate(() => {
        const el = document.querySelector('#topic-entry')
        const list = document.getElementById(el.getAttribute('aria-controls') ?? '')
        return { role: el.getAttribute('role'), expanded: el.getAttribute('aria-expanded'), listRole: list?.getAttribute('role'), options: list?.querySelectorAll('[role=option]').length ?? 0 }
      })
      check(open.role === 'combobox' && open.expanded === 'true' && open.listRole === 'listbox' && open.options > 1, `combobox: typing opens a list of matches (${JSON.stringify(open)})`)
      await box.press('ArrowDown')
      await box.press('ArrowDown')
      const active = await page.evaluate(() => {
        const el = document.querySelector('#topic-entry')
        const id = el.getAttribute('aria-activedescendant')
        const opt = id ? document.getElementById(id) : null
        return { id, selected: opt?.getAttribute('aria-selected'), text: opt?.textContent ?? '' }
      })
      check(active.id !== null && active.selected === 'true', `combobox: the arrows move the active option (${JSON.stringify(active)})`)
      await box.press('Escape')
      check((await box.getAttribute('aria-expanded')) === 'false', 'combobox: Escape closes the list')
      await box.fill('/robot/part_0')
      await box.press('ArrowDown')
      const before = fake.allFrames().filter((f) => f.type === 'subscribe').length
      await box.press('Enter')
      await page.waitForTimeout(400)
      const subs = fake.allFrames().filter((f) => f.type === 'subscribe')
      check(subs.length === before + 1, `combobox: Enter on the active option shows that one topic (${subs.length - before} new subscribe)`)
      check((await box.inputValue()) === '' && (await box.getAttribute('aria-expanded')) === 'false', 'combobox: after Enter the box is empty and the list is closed')

      // the field search: the arrows move the selection, which is said in words and marked on the row (not by colour alone)
      const fs = page.locator('#field-search')
      await fs.fill('a')
      await page.waitForTimeout(300)
      const n = await page.locator('li[aria-current]').count()
      await fs.press('ArrowDown')
      const said = await page.locator('[role=status]').filter({ hasText: 'fields found' }).first().innerText()
      check(n === 1 && /Selected 2: \//.test(said), `field search: one row is marked current and the selection is said (${n} marked; "${said.slice(0, 70)}")`)
    } finally {
      await page.close()
    }
  }
}
