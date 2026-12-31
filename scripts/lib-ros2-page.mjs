// check-layout, section 22: the page on a ROS 2 bridge. Such a bridge has topics and no G1 state, so the topic workbench is all there is: no
// drive panel, nothing of the G1 monitor and no way to it, no false alarm about a missing robot state, and a true one when the bridge is gone.
import { FakeV2Bridge, attachRoute } from './lib-fake-v2.mjs'
import { PAGE_READY_MS, guardCsp } from './lib-browser.mjs'
import { BRIDGE, fixtures, newBridge, playable, sleep } from './lib-topics-ui.mjs'

const WAIT = 8000
const LOST = 'Connection to the ROS 2 bridge lost, so its topics are not live. Retrying every 3 s.'
const HUNG = 'The ROS 2 bridge has sent nothing for over 3 s, so its topics are not live.'
/** What a ROS 2 bridge must never bring on the page, also not for one moment. Text is looked for in the header alone. */
const NEVER = {
  'drive panel': '[aria-labelledby=teleop-heading]',
  workspaces: '[role=tablist][aria-label=Workspace]',
  'robot state': '[role=group][aria-label="Robot state and alert status"]',
  'robot type': 'header [aria-label^="Robot:"]',
  'connect screen': 'section[aria-labelledby=start-heading]',
}
const WORDS = ['HALT', 'NO DATA', 'OFFLINE', 'CONNECTING', 'ROBOT', 'SIM', 'LIVE']

const topic = (F, id, name, more = {}) => ({ id, topic: name, type: 'check/X', schema: F.T.FIXTURE_SCHEMA, rateHz: 20, ...more, extra: { publishers: 1, ...more.extra } })

/**
 * The page on `rig.fake`; another bridge put there answers the next connection. `rig.saw(from)` lists what was on the page since the last
 * `rig.watch()`, however short. `tour`: as for a user who has never seen the tour. `unplugged` refuses every connection.
 */
async function openRos2(browser, url, { ros2 = {}, channels, width = 1440, height = 900, query = `?ws=${encodeURIComponent(BRIDGE)}`, tour = false, textScale = 100, fake, missing = null } = {}) {
  const F = await fixtures()
  const page = await browser.newPage({ viewport: { width, height } })
  const rig = { page, F, errors: [], sockets: 0, unplugged: false, down: false, fake: fake ?? new FakeV2Bridge({ ros2, channels: channels ?? [topic(F, 1, '/a'), topic(F, 2, '/b')] }), fakes: [] }
  page.on('pageerror', (e) => rig.errors.push(String(e)))
  await guardCsp(page)
  await page.addInitScript(
    ([seen, never, words, scale]) => {
      try {
        if (seen) localStorage.setItem('roco.tour.v1', '1')
        localStorage.setItem('roco.ui.v1', JSON.stringify({ intros: ['run', 'analyze', 'review'], textScale: scale }))
      } catch {}
      window.__saw = new Set()
      const look = () => {
        for (const [name, selector] of never) if (document.querySelector(selector)) window.__saw.add(name)
        const shown = document.querySelector('header')?.textContent ?? ''
        for (const w of words) if (new RegExp(`(^|[^A-Z])${w}([^A-Z]|$)`).test(shown)) window.__saw.add(w)
      }
      new MutationObserver(look).observe(document, { childList: true, subtree: true, characterData: true, attributes: true })
      window.__watch = () => (window.__saw.clear(), look())
    },
    [!tour, Object.entries(NEVER), WORDS, textScale],
  )
  const { origin } = new URL(url)
  if (missing) await page.route(missing, (route) => route.fulfill({ status: 404 }))
  await page.route(`${origin}/`, (route) => (rig.down && route.request().resourceType() === 'fetch' ? route.abort('connectionrefused') : route.fallback()))
  await page.routeWebSocket(/bridge\.test/, (s) => {
    rig.sockets++
    if (rig.unplugged) return void s.close()
    if (!rig.fakes.includes(rig.fake)) rig.fakes.push(rig.fake)
    attachRoute(rig.fake, s)
  })
  /** Ends every connection. What answers the next one is `rig.fake`. */
  rig.drop = () => {
    for (const f of rig.fakes)
      for (const c of f.clients.filter((c) => !c.closed)) {
        c.transport.close()
        f.closed(c)
      }
  }
  rig.shows = (locator, timeout = WAIT) => locator.first().waitFor({ state: 'visible', timeout }).then(() => true, () => false)
  rig.gone = (locator, timeout = WAIT) => locator.first().waitFor({ state: 'detached', timeout }).then(() => true, () => false)
  rig.workbench = () => rig.shows(page.getByRole('heading', { name: 'Topic workbench', exact: true }), PAGE_READY_MS)
  rig.says = (text, timeout) => rig.shows(page.getByText(text, { exact: true }), timeout)
  rig.lists = (name, timeout) => rig.shows(page.locator('table tbody tr', { hasText: name }), timeout)
  rig.row = (name) => page.locator('table tbody tr', { hasText: name }).first()
  rig.header = () => page.locator('header').innerText().then((t) => t.replace(/\s+/g, ' ').trim())
  rig.word = (w, timeout = WAIT) => rig.shows(page.locator('header').getByText(w, { exact: true }), timeout)
  rig.watch = () => page.evaluate(() => window.__watch())
  rig.saw = () => page.evaluate(() => [...window.__saw].sort().join(', '))
  rig.now = async () => {
    const on = []
    for (const [name, selector] of Object.entries(NEVER)) if (await page.locator(selector).count()) on.push(name)
    return on.join(', ')
  }
  rig.sideways = () => page.evaluate(() => document.documentElement.scrollWidth > innerWidth || (document.querySelector('main')?.scrollWidth ?? 0) > (document.querySelector('main')?.clientWidth ?? 0))
  /** Every frame the page sent to a ROS 2 bridge: on the monitor's connection none at all, on the workbench's only the five message types. */
  rig.sent = () => {
    const wrong = []
    for (const f of rig.fakes.filter((f) => f.ros2)) {
      for (const c of f.clients) if (!c.welcomed) for (const x of c.frames) wrong.push(x.binary ? 'binary' : x.text.slice(0, 60))
      for (const x of f.badFrames()) wrong.push(`bad ${x.binary ? 'binary' : x.text.slice(0, 60)}`)
    }
    return wrong
  }
  await page.goto(`${origin}/${query}`)
  await page.waitForSelector('header', { timeout: PAGE_READY_MS })
  page.setDefaultTimeout(WAIT)
  return rig
}

async function on(browser, url, check, at, options, run) {
  let rig
  const timers = []
  try {
    rig = await openRos2(browser, url, options)
    rig.every = (ms, f) => timers.push(setInterval(f, ms))
    await run(rig, (ok, what) => check(ok, `22, ${at}: ${what}`))
    const wrong = rig.sent()
    check(wrong.length === 0, `22, ${at}: nothing was sent to the ROS 2 bridge that must not be (${wrong.length}: ${[...new Set(wrong)].slice(0, 3).join(' | ')})`)
    check(rig.errors.length === 0, `22, ${at}: no page errors (${rig.errors[0] ?? ''})`)
  } catch (e) {
    check(false, `22, ${at}: stopped (${String(e?.message ?? e).split('\n')[0]})`)
  } finally {
    timers.forEach(clearInterval)
    await rig?.page.close()
  }
}

/** A G1 that is read (`drive` false), or one of the first bridges that may also be driven: it says no hello. Its state comes every 80 ms. */
async function g1(rig, drive = false) {
  const fake = await newBridge([topic(rig.F, 1, '/of_the_g1')], { source: 'robot', iface: 'eth0' })
  if (drive) fake.hello = () => ({ type: 'ready' })
  const frames = rig.F.sample.snapshots[30]
  rig.every(80, () => {
    for (const c of fake.clients) {
      if (c.closed || c.welcomed) continue
      for (const f of frames) if (typeof f !== 'string') fake.binary(c, Buffer.from(f))
      if (!drive) for (const f of frames) if (typeof f === 'string') fake.text(c, JSON.parse(f))
    }
  })
  return fake
}
const g1Shows = async (rig) => (await rig.shows(rig.page.locator(NEVER.workspaces), PAGE_READY_MS)) && (await rig.shows(rig.page.locator(NEVER['robot state'])))

/** 22.1: the page as it opens, with and without `?monitor=1`, and that it stays so. */
export async function ros2OpensCases({ browser, url, check }) {
  for (const query of [`?ws=${encodeURIComponent(BRIDGE)}`, `?monitor=1&ws=${encodeURIComponent(BRIDGE)}`]) {
    await on(browser, url, check, query.slice(0, 12), { query, tour: true, ros2: { domain: 0 } }, async (rig, ok) => {
      const { page } = rig
      ok(await rig.workbench(), 'the workbench opens by itself')
      ok((await rig.lists('/a')) && (await rig.lists('/b')), 'with the topics of the bridge')
      ok(await rig.word('ROS 2'), 'the header says ROS 2')
      ok(/ROS 2 · Humble · domain 0/.test(await rig.header()), `and which one (${await rig.header()})`)
      await rig.watch()
      const sockets = rig.sockets
      // a fixed wait, because nothing may come: the page's rule for a G1 without state is 250 ms, its rule for a silent bridge 3 s
      await sleep(10_000)
      ok((await rig.saw()) === '', `for 10 s nothing of the G1 and no alarm is on the page (${await rig.saw()})`)
      const said = (await page.getByRole('alert').allInnerTexts()).filter((t) => t.trim())
      ok(said.length === 0, `and no message (${said.join(' | ')})`)
      ok(rig.sockets === sockets, `the connections stay (${rig.sockets - sockets} new)`)
      ok((await page.getByRole('dialog').count()) === 0, 'the tour of the G1 monitor does not open')
      for (const [w, h] of [
        [320, 640],
        [390, 844],
        [768, 1024],
        [1440, 900],
      ]) {
        await page.setViewportSize({ width: w, height: h })
        const chip = await page.locator('header').getByText('ROS 2', { exact: true }).boundingBox()
        ok(!(await rig.sideways()) && chip !== null && chip.x >= 0 && chip.x + chip.width <= w, `${w}x${h}: the header names ROS 2 and nothing runs off the side`)
        const cut = await page.locator('header').getByText(/domain 0$/).evaluate((e) => e.scrollWidth - e.clientWidth)
        ok(w < 390 || cut <= 0, `${w}x${h}: the domain is not cut off (${cut} px)`)
      }
    })
  }
}

/** 22.2: no false alarm for a page that was busy, a true one for a bridge that hangs or is gone, and both end by themselves. */
export async function ros2SilentCases({ browser, url, check }) {
  await on(browser, url, check, 'silent', {}, async (rig, ok) => {
    const { page } = rig
    ok((await rig.workbench()) && (await rig.lists('/a')), 'the workbench opens')
    await rig.watch()
    const sockets = rig.sockets
    await page.evaluate(() => {
      const end = performance.now() + 4500
      while (performance.now() < end);
    })
    await sleep(1500) // two looks of the page's timers: nothing may come
    ok((await rig.saw()) === '' && rig.sockets === sockets, `a page that was busy for 4.5 s raises no alarm and keeps its connections (${await rig.saw()}, ${rig.sockets - sockets} new)`)

    rig.fake.quiet = true
    ok(await rig.says(HUNG), 'a bridge that hangs is said to be silent')
    ok(await rig.word('NO DATA'), 'and in the header')
    ok(await rig.shows(page.locator('#topics').getByText(/Nothing came from it for over 3 s\./)), 'and in the workbench')
    ok((await rig.now()) === '', `nothing of the G1 is shown for it (${await rig.now()})`)
    rig.fake.quiet = false
    ok(await rig.gone(page.getByText(HUNG, { exact: true })), 'the message goes when the bridge speaks again')
    ok((await rig.word('ROS 2')) && (await rig.lists('/a')), 'and the topics are back')
  })
  // the robot was restarted or the Wi-Fi changed: the open connections are dead and nobody closes them, but a new one is answered
  await on(browser, url, check, 'old connections dead', { query: `?ws=${encodeURIComponent(`${BRIDGE.replace(/\/$/, '')}/?token=s3cret`)}` }, async (rig, ok) => {
    const { page } = rig
    ok((await rig.workbench()) && (await rig.lists('/a')), 'the workbench opens')
    ok((await rig.shows(page.getByText(/^Connected to .*token=…/))) && !(await page.locator('body').innerText()).includes('s3cret'), "the bridge's address is shown without its token")
    const old = rig.fake
    rig.fake = new FakeV2Bridge({ ros2: {}, channels: [topic(rig.F, 1, '/a'), topic(rig.F, 2, '/new')] })
    old.quiet = true
    // the message about the silence may be there for a few ms only, so it is not waited for
    ok((await rig.lists('/new')) && (await rig.gone(page.getByText(HUNG, { exact: true }))) && (await rig.word('ROS 2')), 'the topics are back, and the message goes by itself')
    ok(old.clients.every((c) => c.closed) && rig.fake.clients.filter((c) => !c.closed).length === 2, `the dead connections were given up, and there are two new ones (${old.clients.filter((c) => !c.closed).length} left, ${rig.fake.clients.filter((c) => !c.closed).length} new)`)
    await rig.watch()
    await sleep(4000) // over 3 s: nothing may come
    ok((await rig.saw()) === '' && rig.fake.clients.length === 2, `and it stays so (${await rig.saw()}, ${rig.fake.clients.length} connections)`)
  })
  // the message on the smallest screen with large text
  await on(browser, url, check, '320 px, 130 %', { width: 320, height: 640, textScale: 130 }, async (rig, ok) => {
    const { page } = rig
    ok(await rig.workbench(), 'the workbench opens')
    rig.fake.quiet = true
    const text = page.getByText(HUNG, { exact: true })
    await rig.shows(text)
    const [t, b, line] = [await text.boundingBox(), await page.getByRole('button', { name: 'Reconnect', exact: true }).first().boundingBox(), await text.evaluate((e) => parseFloat(getComputedStyle(e).lineHeight))]
    ok(t !== null && b !== null && t.height <= line * 6 + 1, `the message takes ${t && Math.round(t.height / line)} lines, at most 6`)
    ok(b !== null && b.x >= 8 && b.x + b.width <= 312 && !(await rig.sideways()), `and its button is clear of the edge (${b && Math.round(b.x)} to ${b && Math.round(b.x + b.width)} px)`)
  })
  await on(browser, url, check, 'gone and back', {}, async (rig, ok) => {
    const { page } = rig
    ok((await rig.workbench()) && (await rig.lists('/a')), 'the workbench opens')
    await page.getByRole('button', { name: 'Show /a', exact: true }).click()
    await rig.shows(page.getByRole('button', { name: 'Stop showing /a', exact: true }))
    await rig.watch()
    rig.unplugged = true
    rig.drop()
    ok(await rig.says(LOST), 'a lost connection is said')
    ok(await rig.shows(page.getByText('Waiting for the bridge', { exact: true })), 'the shown topic waits for the bridge, not for a publisher')
    ok(await rig.word('OFFLINE'), 'the header says OFFLINE')
    // one try in vain, so the page has been through CONNECTING and back
    const tried = rig.sockets
    for (let i = 0; i < 120 && rig.sockets < tried + 3; i++) await sleep(50)
    ok(await rig.workbench(), 'the workbench stays')
    rig.unplugged = false
    ok(await rig.gone(page.getByText(LOST, { exact: true })), 'the message goes when the bridge is back')
    ok(await rig.shows(page.getByRole('button', { name: 'Stop showing /a', exact: true })), 'and the topic is shown again')
    const saw = (await rig.saw()).split(', ').filter((x) => x in NEVER)
    ok(saw.length === 0, `in all that time nothing of the G1 was on the page (${saw})`)
  })
}

/** 22.3: another kind of bridge answers, on the same address or on another one chosen in Settings. Nothing of the last one stays. */
export async function ros2OtherBridgeCases({ browser, url, check }) {
  await on(browser, url, check, 'same address', {}, async (rig, ok) => {
    const { page } = rig
    const ros = rig.fake
    ok((await rig.workbench()) && (await rig.lists('/a')), 'the workbench opens')
    rig.fake = await g1(rig)
    rig.drop()
    ok(await g1Shows(rig), 'a G1 bridge there instead: the page shows the G1 monitor by itself')
    ok((await page.locator('#topics').count()) === 0 && (await rig.word('ROBOT')), `and says ROBOT (${await rig.header()})`)
    ok(await rig.shows(page.locator('button[data-action=topics]')), 'with its button to the workbench')
    rig.fake = ros
    rig.drop()
    ok((await rig.workbench()) && (await rig.lists('/a')) && (await rig.word('ROS 2')), 'the ROS 2 bridge again: the workbench again')
    ok((await rig.now()) === '', `and nothing of the G1 (${await rig.now()})`)
    await rig.watch()
    await sleep(1500) // what was held back would come now
    ok((await rig.saw()) === '', `also not a moment later (${await rig.saw()})`)
    rig.fake = await g1(rig)
    rig.fake.quiet = true // it connects and says nothing yet: no reading of the first G1 may show
    rig.drop()
    await sleep(4000)
    ok((await rig.now()) === '', `a bridge that has not said what it is brings nothing of the G1 back (${await rig.now()})`)
  })
  await on(browser, url, check, 'chosen in Settings', {}, async (rig, ok) => {
    const { page } = rig
    ok(await rig.workbench(), 'the workbench opens')
    rig.fake = await g1(rig)
    await page.locator('[data-action=settings]').first().click()
    await page.getByLabel('WebSocket address').fill('ws://other.bridge.test:8765/')
    await page.getByRole('button', { name: 'Save & apply', exact: true }).click()
    ok(await g1Shows(rig), 'a G1 bridge on another address: the page shows the G1 monitor by itself')
    ok((await page.locator('#topics').count()) === 0, 'and not the workbench')
    await page.locator('button[data-action=topics]').click()
    ok((await rig.lists('/of_the_g1')) && (await rig.shows(page.locator('#topics').getByRole('button', { name: 'G1 monitor', exact: true }))), 'its workbench has the way back to the G1 monitor')
  })
  await on(browser, url, check, 'E-stop before', {}, async (rig, ok) => {
    const { page } = rig
    const ros = rig.fake
    ok(await rig.workbench(), 'the workbench opens')
    rig.fake = await g1(rig, true)
    rig.drop()
    const stop = page.getByRole('button', { name: /^Emergency stop/ }).first()
    ok(await rig.shows(stop, PAGE_READY_MS), 'a bridge that may be driven: the drive panel with its E-stop is back')
    await stop.click()
    ok(await rig.says('Emergency stop latched. Actuator drive is disabled.'), 'the E-stop is latched')
    rig.fake = ros
    rig.drop()
    ok((await rig.workbench()) && (await rig.lists('/a')) && (await rig.word('ROS 2')), 'the ROS 2 bridge again: the workbench')
    ok((await page.getByText(/Emergency stop latched/).count()) === 0 && (await rig.now()) === '', `with no E-stop message and no drive panel (${await rig.now()})`)
  })
}

/** 22.4: an open recording and an open dialog stay when a bridge comes, goes or changes. */
export async function ros2StaysCases({ browser, url, check }) {
  await on(browser, url, check, 'open recording', {}, async (rig, ok) => {
    const { page } = rig
    const close = page.getByRole('button', { name: 'Close the recording', exact: true })
    ok(await rig.workbench(), 'the workbench opens')
    await page.locator('#topics input[type=file][accept=".mcap"]').setInputFiles({ name: 'walk.mcap', mimeType: 'application/octet-stream', buffer: await playable() })
    ok(await rig.shows(close), 'a recording opens')
    ok(await rig.shows(page.getByText('Header and alerts: the ROS 2 bridge · Workbench: the recording walk.mcap')), 'the line above it names the ROS 2 bridge')
    rig.drop()
    for (let i = 0; i < 200 && !rig.fake.clients.some((c) => !c.closed); i++) await sleep(50)
    ok((await rig.word('ROS 2')) && (await close.isVisible()), 'it stays when the bridge comes back')
    rig.fake = await g1(rig)
    rig.drop()
    ok(await rig.word('ROBOT', PAGE_READY_MS), 'a G1 bridge answers')
    ok((await close.isVisible()) && (await rig.shows(page.locator('#topics'))), 'the recording is still open')
    ok(await rig.shows(page.locator('#topics').getByRole('button', { name: 'G1 monitor', exact: true })), 'and the way to the G1 monitor is there now')
  })
  await on(browser, url, check, 'open dialog', {}, async (rig, ok) => {
    const { page } = rig
    ok(await rig.workbench(), 'the workbench opens')
    await page.locator('[data-action=settings]').first().click()
    const settings = page.getByRole('dialog', { name: 'Settings' })
    const said = await settings.innerText()
    ok(said.includes('Live ROS 2 bridge') && !/robot bridge|250 ?ms|safety halt/i.test(said), 'Settings names the ROS 2 bridge, and not the rules of the G1 monitor')
    await page.getByLabel('WebSocket address').fill('ws://half.typed')
    rig.drop()
    ok(await rig.word('OFFLINE'), 'the bridge goes')
    ok(await rig.word('ROS 2'), 'and comes back')
    ok((await page.getByLabel('WebSocket address').inputValue()) === 'ws://half.typed', 'what was typed in Settings is still there')
  })
}

/** 22.5: keys, palette, help, layouts and a broken workbench: none leads to the G1 monitor. */
export async function ros2NoWayCases({ browser, url, check }) {
  await on(browser, url, check, 'keys', {}, async (rig, ok) => {
    const { page } = rig
    ok((await rig.workbench()) && (await rig.lists('/a')), 'the workbench opens')
    await rig.watch()
    await page.locator('#topics').focus()
    for (const k of ['1', '2', '3', '/', 'm', 'a', ' ', 'Escape', 'w']) await page.keyboard.press(k)
    await sleep(300)
    ok((await rig.saw()) === '' && (await page.locator('#topics').isVisible()) && (await page.getByRole('dialog').count()) === 0, `the keys of the G1 monitor do nothing (${await rig.saw()})`)
    ok((await page.getByRole('button', { name: /G1 monitor/ }).count()) === 0, 'no button to the G1 monitor')
    ok((await page.locator('button[data-action=topics]').count()) === 0, 'and none to the workbench, which is there')
    ok((await page.locator('button[data-action=sound], button[data-action=voice], button[data-action=tools]').count()) === 0, 'no sound or speech for alerts')

    await page.keyboard.press('?')
    const help = page.getByRole('dialog', { name: 'Help' })
    ok(await rig.shows(help), '? opens the help')
    const text = await help.innerText()
    ok(!/g1_ctrl|tour|lowstate|Passive|Alert|Velocity/i.test(text) && /Settings/.test(text) && /Theme/i.test(text), `with what there is here, and nothing of the G1 (${text.replace(/\s+/g, ' ').slice(0, 200)})`)
    await page.keyboard.press('Escape')
    await rig.gone(help)

    await page.keyboard.press('Control+k')
    const palette = page.getByRole('dialog', { name: 'Command palette' })
    ok(await rig.shows(palette), 'Ctrl+K opens the palette')
    const items = await palette.getByRole('option').allInnerTexts()
    const g1Things = items.filter((t) => /G1|Workspace|Alert|Joint|Replay|Plot|Topic workbench|\bmark\b/i.test(t))
    ok(items.length > 5 && g1Things.length === 0, `with nothing of the G1 (${items.length} entries, ${g1Things.slice(0, 3).join(' | ')})`)
    await page.keyboard.press('Escape')
    await rig.gone(palette)

    const layouts = page.locator('#topics section', { has: page.getByRole('heading', { name: 'Layouts' }) }).first()
    const choice = layouts.locator('select').first()
    ok((await choice.locator('option').allInnerTexts()).join('|') === 'None saved', `no layout is offered while none is saved (${(await choice.locator('option').allInnerTexts()).join('|')})`)
    ok(await layouts.getByRole('button', { name: 'Apply', exact: true }).isDisabled(), 'and there is nothing to apply')
  })
  await on(browser, url, check, 'workbench not loaded', { missing: /\/assets\/TopicsSurface-/ }, async (rig, ok) => {
    const { page } = rig
    const reload = page.getByRole('button', { name: 'Reload the page', exact: true })
    ok(await rig.shows(reload, PAGE_READY_MS), 'the message with its reload button')
    ok((await page.getByRole('button', { name: /G1 monitor/ }).count()) === 0, 'and no button to the G1 monitor')
    rig.down = true
    await reload.click()
    ok(await rig.says('This page goes on as before.'), 'with the server down it does not speak of a robot state and alerts')
  })
}

/** 22.6: what the list says about a topic: no schema, publishers, rates that are only measured for shown topics, and data that is late or left out. */
export async function ros2TopicCases({ browser, url, check }) {
  const F = await fixtures()
  const WHY = 'No package my_robot_msgs on this computer. Source its workspace before you start ROCO.'
  const channels = () => [
    topic(F, 1, '/scan', { extra: { publishers: 2 } }),
    topic(F, 2, '/still', { rateHz: 0 }),
    topic(F, 3, '/odd', { type: 'my_robot_msgs/msg/Odd', schema: '', extra: { schemaError: WHY } }),
    topic(F, 4, '/tf', { type: 'tf2_msgs/msg/TFMessage', extra: { publishers: 3 } }),
  ]
  const SHARE = 'Its 2 publishers share one rate here, so one of them may be shown less often.'
  for (const path of ['rclpy', 'native']) {
    await on(browser, url, check, `topics, ${path}`, { ros2: { path }, channels: channels() }, async (rig, ok) => {
      const { page } = rig
      const cells = (name) => rig.row(name).locator('td, th').allInnerTexts()
      const show = async (name) => {
        await page.getByRole('button', { name: `Show ${name}`, exact: true }).click()
        await rig.shows(page.getByRole('button', { name: `Stop showing ${name}`, exact: true }))
      }
      ok((await rig.workbench()) && (await rig.lists('/scan')), 'the workbench opens')
      ok((await cells('/odd')).join(' ').includes(WHY), 'a type without a schema says why, in its row')
      const breaks = await rig.row('/odd').getByText(WHY, { exact: true }).evaluate((e) => getComputedStyle(e).wordBreak)
      ok(breaks === 'normal', `and does not break inside words (${breaks})`)
      ok((await cells('/scan'))[2] === '2' && (await cells('/tf'))[2] === '3' && (await cells('/still'))[2] === '1', 'the number of publishers')
      ok((await cells('/scan'))[3] === 'not measured until shown', `no rate is made up (${(await cells('/scan'))[3]})`)
      for (const name of ['/scan', '/still', '/tf']) await show(name)
      ok(await rig.shows(rig.row('/scan').getByText(/^20(\.0)?$/)), `the rate comes once the topic is shown (${(await cells('/scan'))[3]})`)
      const said = (await cells('/scan')).join(' ').includes(SHARE)
      ok(said === (path === 'rclpy'), `that its publishers share a rate is said for rclpy alone (${said})`)
      ok(!(await cells('/tf')).join(' ').includes('share one rate'), 'and not for a type whose publishers are told apart')

      const data = page.getByLabel('Has data', { exact: true })
      await rig.shows(rig.row('/still').getByText(/^0(\.0)?$/))
      await data.check()
      ok(await rig.gone(page.locator('table tbody tr', { hasText: '/still' })), '"Has data" leaves out a topic that was measured and is silent')
      ok((await rig.lists('/odd')) && (await rig.lists('/scan')), 'and keeps one that nobody has measured')
      await data.uncheck()

      rig.fake.advertise([topic(F, 1, '/scan', { extra: { publishers: 1 } })])
      await rig.shows(rig.row('/scan').locator('td, th').nth(2).getByText('1', { exact: true }))
      ok(/^20(\.0)?$/.test((await cells('/scan'))[3]) && !(await cells('/scan')).join(' ').includes(SHARE), `with one publisher less the rate stays and the note goes (${(await cells('/scan')).join(' | ')})`)

      const client = rig.fake.v2clients()[0]
      const subs = [...client.subs]
      rig.fake.stats(client, subs.map(([, s]) => ({ id: s.channel, rateHz: 20 })), subs.map(([id], i) => ({ id, forwarded: 5, droppedByRate: 0, droppedByBytes: i ? 0 : 3, droppedByLag: i ? 0 : 4, oversize: 0 })))
      ok(await rig.shows(rig.row('/scan').getByText('7 messages left out so far: more data than the bridge or the link lets through, so newer ones took their place.')), 'messages the link had no room for are counted in the row')
      ok(!(await rig.sideways()), 'nothing runs off the side')
    })
  }
  await on(browser, url, check, 'late data', {}, async (rig, ok) => {
    const { page } = rig
    const LATE = /^The data reaches this page over \d+ s late: the link or this computer cannot keep up\./
    ok((await rig.workbench()) && (await rig.lists('/a')), 'the workbench opens')
    await page.getByRole('button', { name: 'Show /a', exact: true }).click()
    for (let i = 0; i < 100 && !rig.fake.v2clients()[0]?.subs.size; i++) await sleep(20)
    // the bridge's clock is 58 days off
    let from = null
    const late = () => (from === null ? 0 : Math.min(6000, performance.now() - from))
    rig.every(100, () => rig.fake.publish('/a', F.T.encode(F.T.FIXTURE_SCHEMA, { x: 1 }), BigInt(Math.round(performance.now() - late() + 5e9)) * 1000000n))
    ok(await rig.shows(rig.row('/a').getByText('<1 s', { exact: true })), `the age of a topic that comes on time (${(await rig.row('/a').innerText()).replace(/\s+/g, ' ')})`)
    await sleep(3000) // three stats: nothing may be said
    ok((await page.getByText(LATE).count()) === 0, 'data that comes on time is not called late')
    from = performance.now()
    ok(await rig.shows(page.getByText(LATE), 12_000), 'data that waits longer and longer on the way is called late')
    from = null
    ok(await rig.gone(page.getByText(LATE), 12_000), 'and no longer once it comes on time again')
  })
}

/** 22.7: a hello from any other program. `source: "ros2"` decides; a field that is not what the protocol says is not shown. */
export async function ros2HelloCases({ browser, url, check }) {
  const long = 'x'.repeat(20_000)
  for (const [at, ros2, header] of [
    ['only the source', { bridge: undefined, readOnly: undefined, domain: undefined, distro: undefined, rmw: undefined, path: undefined, session: undefined }, /^ROS 2$/],
    ['wrong types', { bridge: 5, readOnly: 'no', domain: '7', distro: ['humble'], rmw: 1, path: {}, session: 'x', limits: 3, modeMachine: 'a', demo: { title: 'x' } }, /^ROS 2$/],
    ['very long', { bridge: long, domain: 1e300, distro: long, rmw: long, path: long, session: { id: long, startedAt: long } }, /^ROS 2$/],
    ['markup', { distro: '<img src=x onerror=window.__pwn=1>', domain: 3 }, /^ROS 2 · domain 3$/],
    ['not read-only', { readOnly: false }, /^ROS 2 · Humble · domain 7$/],
    ['64 letters', { distro: 'w'.repeat(64) }, /^ROS 2 · W/],
  ]) {
    await on(browser, url, check, `hello, ${at}`, { ros2, width: 390, height: 844 }, async (rig, ok) => {
      ok((await rig.workbench()) && (await rig.lists('/a')) && (await rig.word('ROS 2')), 'the workbench opens with its topics')
      const chip = (await rig.page.locator('header').getByText('ROS 2', { exact: true }).locator('..').innerText()).replace(/\s+/g, ' ').trim()
      ok(header.test(chip), `the header says no more than what is right (${chip.slice(0, 80)})`)
      await sleep(1000)
      ok((await rig.now()) === '', `nothing of the G1 (${await rig.now()})`)
      ok(!(await rig.sideways()), 'nothing runs off the side')
      ok((await rig.page.evaluate(() => window.__pwn)) === undefined, 'and nothing of it ran')
    })
  }
}
