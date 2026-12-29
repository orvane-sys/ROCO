// check-layout, section 20: a part of the page that cannot be loaded, as after an update of ROCO while the page was open. One file of the
// built page answers 404 (or its server goes away) with a live robot on the page. The header, the robot's state and the alerts must
// stay, the message must say what a reload does, and the reload must neither lose the page nor put a secret in its address.
import { BRIDGE, JOINT_TOPIC, fixtures, newBridge, playable, sleep } from './lib-topics-ui.mjs'
import { attachRoute } from './lib-fake-v2.mjs'
import { PAGE_READY_MS, guardCsp } from './lib-browser.mjs'

const WORKBENCH = /\/assets\/TopicsSurface-/
const IMPORTER = /\/assets\/ImportRobotDialog-/
const PLOT = /\/assets\/JointPlot-/
const VIEW3D = /\/assets\/DigitalTwin-/
const POSER = /\/assets\/PosePanel-/
const READER = /\/assets\/topicWorker-/
const UNZIPPER = /\/assets\/zipWorker-/
const GITHUB = /\/assets\/githubSource-/

const UPDATED = 'ROCO was updated since this page was opened. Reload the page to use this part.'
const UNREACHABLE = 'This part of ROCO could not be loaded: its server could not be reached or returned an error. Check the connection, then reload the page.'
const NEITHER = /^This part of ROCO could not be loaded( \(.+\))?\. Reload the page to try again\.$/
const SAYS = {
  reenter: 'Enter the bridge address again in Settings after the reload. Until then this page may show another robot or the sample.',
  robot: 'Import your robot again after the reload.',
  sound: 'Alert sound may need a click on the page after the reload.',
  recording: 'An open recording has to be opened again after the reload.',
  kept: 'Marks and guided-check ticks are kept.',
  lost: 'Marks and guided-check ticks made here are lost.',
}
const STILL_DOWN = "The page's server still does not answer with ROCO, so this page was not reloaded."
const GOES_ON = "The robot's state and alerts go on here."
const AS_BEFORE = 'This page goes on as before.'
const PORTAL = '<!doctype html><html><body><form action="/login">Sign in</form></body></html>'
const LINK = (name) => `<link name="${name}"><inertial><mass value="1"/><inertia ixx="1" iyy="1" izz="1" ixy="0" ixz="0" iyz="0"/></inertial></link>`
const BOX = `<robot name="box_bot">${LINK('base')}${LINK('arm')}<joint name="turn" type="revolute"><parent link="base"/><child link="arm"/><axis xyz="0 0 1"/><limit lower="-1" upper="1" effort="1" velocity="1"/></joint></robot>`
const WAIT = 8000

/**
 * The page on a fake live robot whose state and alerts the check sets (`rig.state`, `rig.alert`), and a page server it can break:
 *   rig.missing  files that answer 404          rig.instead  [file, script] pairs answered with another script
 *   rig.index    how the server answers when the page asks for itself: 'same', 'updated' (another entry file), 'refused', 500, 'portal' (a
 *                login page) or 'slow' (as 'same', once `rig.answer()` is called)
 *   rig.replay   the bridge's playback message, for a feed that is a replay
 *   rig.silent   the robot's data stops; the bridge stays connected
 *   rig.down     the page itself cannot be opened either, as when the server has gone: a reload then shows the browser's error page
 *   rig.unplug() ends every connection to the bridge and refuses new ones, until `rig.unplugged` is false again
 * `feed` changes what the bridge says it is (a simulator, a replay); `word` is the connection word the header then shows.
 */
export async function openRobot(browser, url, { width = 1440, height = 900, ws = BRIDGE, query, ui = {}, missing = [], feed = {}, word = 'ROBOT', unplugged = false } = {}) {
  const F = await fixtures()
  const page = await browser.newPage({ viewport: { width, height } })
  const rig = { page, missing, instead: [], silent: false, replay: null, index: 'same', down: false, answer: null, asked: [], requests: [], said: [], sockets: [], errors: [], state: 'Velocity', alert: false, unplugged }
  page.on('pageerror', (e) => rig.errors.push(String(e)))
  page.on('console', (m) => rig.said.push(m.text()))
  page.on('request', (r) => rig.requests.push([r.url(), JSON.stringify(r.headers()), r.postData() ?? ''].join(' ')))
  await guardCsp(page)
  await page.addInitScript(
    ([p]) => {
      try {
        localStorage.setItem('roco.tour.v1', '1')
        if (!localStorage.getItem('roco.ui.v1')) localStorage.setItem('roco.ui.v1', JSON.stringify({ intros: ['run', 'analyze', 'review'], ...p }))
      } catch {}
    },
    [ui]
  )

  const { origin } = new URL(url)
  await page.route(`${origin}/**`, async (route) => {
    const r = route.request()
    const path = new URL(r.url()).pathname
    if (path === '/' && r.resourceType() === 'fetch') {
      rig.asked.push(r.url())
      const how = rig.index
      if (how === 'refused') return route.abort('connectionrefused')
      if (how === 500) return route.fulfill({ status: 500, contentType: 'text/html', body: 'broken' })
      if (how === 'portal') return route.fulfill({ status: 200, contentType: 'text/html', body: PORTAL })
      if (how === 'slow') await new Promise((go) => (rig.answer = go))
      const served = await route.fetch()
      const html = await served.text()
      return route.fulfill({ response: served, body: how === 'updated' ? html.replace(/index-[\w-]+\.js/, 'index-Newer123.js') : html }).catch(() => {}) // the page may have gone meanwhile
    }
    if (path === '/' && rig.down) return route.abort('connectionrefused')
    if (rig.missing.some((m) => m.test(path))) return route.fulfill({ status: 404 })
    const other = rig.instead.find(([m]) => m.test(path))
    if (other) return route.fulfill({ status: 200, contentType: 'text/javascript', body: other[1] })
    return route.fallback()
  })
  await page.route(/^https:\/\/[^/]*github/, (route) => route.abort())

  // every address on bridge.test is accepted (Chrome itself logs the full address of a socket that fails) and has the same robot
  const fake = await newBridge([{ id: 1, topic: JOINT_TOPIC, type: 'check/X', schema: F.T.FIXTURE_SCHEMA, rateHz: 20 }], { source: 'robot', iface: 'eth0', ...feed })
  await page.routeWebSocket(/bridge\.test/, (s) => {
    rig.sockets.push(s.url())
    if (rig.unplugged) s.close()
    else attachRoute(fake, s)
  })
  rig.unplug = () => {
    rig.unplugged = true
    for (const c of fake.clients.filter((c) => !c.closed)) {
      c.transport.close()
      fake.closed(c)
    }
  }
  const frames = F.sample.snapshots[30]
  const robot = Buffer.from(frames.find((f) => typeof f !== 'string'))
  const texts = frames.filter((f) => typeof f === 'string').map((f) => JSON.parse(f))
  const aux = texts.find((f) => f.type === 'aux')
  const fsm = texts.find((f) => f.type === 'fsm')
  const tilt = { id: 'tilt', kind: 'tilt', joint: null, level: 'critical', peakLevel: 'critical', value: 61, peak: 61, since: aux.t, last: aux.t, text: 'Tilt 61 deg' }
  const timer = setInterval(() => {
    if (rig.silent) return
    for (const c of fake.clients) {
      if (c.closed || c.welcomed) continue // a topic connection gets no robot frames
      fake.text(c, { ...fsm, state: rig.state, events: [] })
      fake.text(c, { ...aux, source: feed.source ?? 'robot', alerts: rig.alert ? [tilt] : [] })
      if (rig.replay) fake.text(c, rig.replay)
      fake.binary(c, robot)
    }
  }, 80)
  page.once('close', () => clearInterval(timer))

  const visible = (locator, timeout = WAIT) => locator.first().waitFor({ state: 'visible', timeout }).then(() => true, () => false)
  const glance = page.locator('header').getByRole('group', { name: 'Robot state and alert status' })
  const mark = () => page.evaluate(() => void (window.__opened = 1))
  rig.live = () => page.locator('header').getByText(word, { exact: true }).waitFor({ timeout: PAGE_READY_MS })
  rig.sees = (text, timeout) => visible(page.getByText(text, { exact: true }), timeout)
  /** Ends the case when the message does not come, at once when the page is blank: everything after it would only wait in vain. */
  rig.mustSee = async (says) => {
    const blank = page.waitForFunction(() => document.getElementById('root')?.childElementCount === 0, null, { timeout: WAIT }).then(() => false, () => new Promise(() => {}))
    if (!(await Promise.race([rig.sees(says), blank]))) throw new Error(`the message is not shown: ${says}`)
  }
  rig.button = (name) => page.getByRole('button', { name, exact: true })
  rig.reloads = () => rig.button('Reload the page')
  /** The page has not been loaded again since it was opened. */
  rig.stayed = () => page.evaluate(() => window.__opened === 1).catch(() => false)
  /** Which of the sentences about a reload are on the page. */
  rig.notes = async () => {
    const on = []
    for (const [k, text] of Object.entries(SAYS)) if (await page.getByText(text, { exact: true }).first().isVisible()) on.push(k)
    return on.join(' ')
  }
  /**
   * What the robot does still reaches the header: a new state, and a new critical alert. The header must first show the old state and no
   * alert, or a header that stopped after an earlier use would pass with what that use left on it.
   */
  rig.reaches = async () => {
    const [had, next] = [rig.state, rig.state === 'Velocity' ? 'Passive' : 'Velocity']
    const critical = glance.getByRole('button', { name: /critical/ })
    if (!(await visible(glance.getByText(had, { exact: true })))) return false
    if (!(await critical.waitFor({ state: 'detached', timeout: WAIT }).then(() => true, () => false))) return false
    rig.state = next
    rig.alert = true
    const state = await visible(glance.getByText(next, { exact: true }))
    const alert = await visible(glance.getByRole('button', { name: /^1 critical/ }), 2000)
    rig.state = had
    rig.alert = false
    return state && alert
  }
  rig.blank = () => page.evaluate(() => (document.getElementById('root')?.childElementCount ?? 0) === 0).catch(() => false)
  rig.openWorkbench = () => page.locator('button[data-action=topics]').click()
  rig.workbenchShows = () => visible(page.getByRole('heading', { name: 'Topic workbench', exact: true }), PAGE_READY_MS)
  rig.openImport = async () => {
    await page.locator('[data-action=settings]').first().click()
    await page.getByRole('button', { name: /Import model/ }).click()
  }
  rig.connectTo = async (address) => {
    const before = rig.sockets.length
    await page.locator('[data-action=settings]').first().click()
    await page.getByLabel('WebSocket address').fill(address)
    await rig.button('Save & apply').click()
    for (let i = 0; i < 100 && rig.sockets.length === before; i++) await sleep(50)
    await rig.live()
  }
  rig.chooseRecording = async (name = 'walk.mcap') => page.locator('#topics input[type=file][accept=".mcap"]').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: await playable() })
  /** Presses the button and waits for the page to have loaded again. */
  rig.reload = async () => {
    await rig.reloads().click()
    const again = await page.waitForFunction(() => window.__opened !== 1 && document.querySelector('header') !== null, null, { timeout: WAIT }).then(() => true, () => false)
    if (again) await mark()
    return again
  }

  await page.goto(`${origin}/${query ?? `?ws=${encodeURIComponent(ws)}`}`)
  if (query === undefined) await rig.live()
  else await page.waitForSelector('header', { timeout: PAGE_READY_MS })
  page.setDefaultTimeout(WAIT)
  await mark()
  return rig
}

/** Runs one case on a page of its own. A case that stops (nothing to click on) is one failed check, and the next still runs. */
export async function on(browser, url, check, at, options, run) {
  let rig
  try {
    rig = await openRobot(browser, url, options)
    await run(rig, (ok, what) => check(ok, `${at}: ${what}`))
    check(rig.errors.length === 0, `${at}: no page errors (${rig.errors[0] ?? ''})`)
  } catch (e) {
    check(false, `${at}: stopped${(await rig?.blank()) ? ', the page is blank' : ''} (${String(e?.message ?? e).split('\n')[0]})`)
  } finally {
    await rig?.page.close()
  }
}

/**
 * Both ends of it can be brought on screen, with nothing over them: the top end scrolled to the top, the bottom end to the bottom. `scrolling`:
 * for a part of the G1 monitor, whose playback row stays at the bottom of the page over what is under it, the page may then be scrolled on.
 */
export const reachable = (at, scrolling = false) =>
  at.evaluate((el, on) => {
    const main = el.closest('main')
    return ['start', 'end'].every((block) => {
      const shows = () => {
        // scrollIntoView also moves boxes that cut off their content, and the page itself: put back what nobody can scroll by hand
        for (let p = el.parentElement; p; p = p.parentElement) if (p.scrollTop > 0 && !/auto|scroll/.test(getComputedStyle(p).overflowY)) p.scrollTop = 0
        const b = el.getBoundingClientRect()
        const y = block === 'start' ? b.top + 2 : b.bottom - 2
        const top = document.elementFromPoint(b.left + b.width / 2, y)
        return b.left >= 0 && b.right <= innerWidth + 1 && top !== null && (top === el || el.contains(top) || top.contains(el))
      }
      el.scrollIntoView({ block })
      if (shows() || !on) return shows()
      const from = main.scrollTop
      for (let by = -main.clientHeight; by <= main.clientHeight; by += 10) {
        main.scrollTop = from + by
        if (shows()) return true
      }
      return false
    })
  }, scrolling).catch(() => false)

/** What the text size setting does (services/uiPrefs.ts). */
export const textSize = async (page, percent) => {
  await page.evaluate((p) => (document.documentElement.style.fontSize = `${p}%`), percent)
  await page.waitForTimeout(200)
}

/** What holds for every part that cannot be loaded: the words, one button, no reload by itself, and the robot goes on above it. */
async function failsWell(rig, ok, says, notes) {
  await rig.mustSee(says)
  ok((await rig.reloads().count()) === 1, `one "Reload the page" button (${await rig.reloads().count()})`)
  ok((await rig.button('Try again').count()) === 0, 'no "Try again", which cannot help')
  const had = await rig.notes()
  ok(had === notes, `it says what a reload does: ${notes} (${had || 'nothing'})`)
  ok(await rig.reaches(), "the robot's new state and a new alert reach the header")
  ok(await rig.stayed(), 'the page did not reload by itself')
}

/** 20.1: the workbench's file is missing, and what the page's server answers when asked. */
export async function missingWorkbenchCases({ browser, url, check }) {
  // nothing is missing: the same questions get the opposite answers, so a failure below is not the fake robot's or the questions'
  await on(browser, url, check, 'nothing missing', {}, async (rig, ok) => {
    ok(await rig.reaches(), "the robot's new state and a new alert reach the header")
    await rig.openWorkbench()
    ok(await rig.workbenchShows(), 'the workbench opens')
    ok(await rig.reaches(), "in the workbench too, the robot's new state and a new alert reach the header")
    ok((await rig.reloads().count()) === 0 && (await rig.notes()) === '' && !(await rig.blank()) && (await rig.stayed()), 'no message, no reload')
    ok(rig.asked.length === 0, `the page does not ask its server for updates (${rig.asked.length})`)
    rig.silent = true
    ok(!(await rig.reaches()), "the question about the header can fail: not when the robot's data has stopped, whatever an earlier use left on it")
  })
  for (const [index, says] of [
    ['updated', UPDATED],
    ['same', NEITHER],
    ['refused', UNREACHABLE],
    [500, UNREACHABLE],
    ['portal', NEITHER],
  ]) {
    await on(browser, url, check, `no workbench file, index ${index}`, { missing: [WORKBENCH] }, async (rig, ok) => {
      rig.index = index
      await rig.openWorkbench()
      await failsWell(rig, ok, says, 'recording kept')
      ok((await rig.button('G1 monitor').count()) === 1, 'one "G1 monitor" button beside the message')
      if (index === 'same') {
        await sleep(3000)
        ok(await rig.stayed(), 'nor does it reload by itself in the next 3 s')
      }
      if (index !== 'updated') return
      rig.missing = []
      ok(await rig.reload(), 'the button reloads the page')
      await rig.live()
      await rig.openWorkbench()
      ok(await rig.workbenchShows(), 'with the file back, the workbench opens after the reload')
    })
  }
}

/** 20.2: the other parts that load later. */
export async function missingPartCases({ browser, url, check }) {
  await on(browser, url, check, 'no import dialog file', { missing: [IMPORTER] }, async (rig, ok) => {
    await rig.openImport()
    const dialog = rig.page.getByRole('dialog')
    await failsWell(rig, ok, NEITHER, 'kept')
    ok((await dialog.getByText(NEITHER).count()) === 1, 'the message stands in a dialog')
    await rig.page.keyboard.press('Escape')
    ok(await dialog.waitFor({ state: 'detached' }).then(() => true, () => false), 'Escape closes it')
    rig.missing = []
    await rig.openImport()
    ok(await rig.reload(), 'opened again, its button reloads the page')
    await rig.live()
    await rig.openImport()
    ok(await rig.page.locator('#gh-link').waitFor().then(() => true, () => false), 'with the file back, the dialog opens after the reload')
  })
  await on(browser, url, check, 'no plot file', { missing: [PLOT] }, async (rig, ok) => {
    await rig.page.getByRole('tab', { name: 'Analyze' }).click()
    await failsWell(rig, ok, NEITHER, 'kept')
    ok((await rig.button('G1 monitor').count()) === 0, 'no "G1 monitor" button on the G1 monitor')
    rig.missing = []
    ok(await rig.reload(), 'the button reloads the page')
    await rig.live()
    await rig.page.getByRole('tab', { name: 'Analyze' }).click()
    ok(await rig.page.locator('[data-action=freeze]').waitFor().then(() => true, () => false), 'with the file back, the plot shows after the reload')
  })
  // the same file is missing on the G1 monitor and, for a recording that moves the model, in the workbench
  await on(browser, url, check, 'no 3D view file', { missing: [VIEW3D] }, async (rig, ok) => {
    await failsWell(rig, ok, NEITHER, 'kept')
    await rig.openWorkbench()
    ok(await rig.workbenchShows(), 'the workbench opens without it')
    ok((await rig.reloads().count()) === 0, 'and shows no message before the 3D view is asked for')
    await rig.chooseRecording()
    await rig.page.locator('label', { hasText: /^Joint topic/ }).locator('select').selectOption(JOINT_TOPIC)
    await rig.button('Use this mapping').click()
    await failsWell(rig, ok, NEITHER, 'recording kept')
  })
  // the joint panel is a part inside the 3D view: only the panel may be replaced. Posing is offered on the sample, not on a live robot.
  for (const inWorkbench of [false, true]) {
    await on(browser, url, check, `no joint panel file${inWorkbench ? ', in the workbench' : ''}`, { missing: [POSER], query: '?demo=1' }, async (rig, ok) => {
      const { page } = rig
      if (inWorkbench) {
        await rig.openWorkbench()
        await rig.chooseRecording()
        await page.locator('label', { hasText: /^Joint topic/ }).locator('select').selectOption(JOINT_TOPIC)
        await rig.button('Use this mapping').click()
      }
      const view = page.locator('section[aria-label$="digital twin"]')
      const pose = view.getByRole('button', { name: 'Pose joints' })
      await pose.waitFor({ timeout: PAGE_READY_MS })
      await view.locator('canvas').evaluate((c) => (c.__first = true))
      /** The drawing is the one from before the click, in sight, and its button can be used. */
      const viewStays = async () => (await view.locator('canvas').evaluateAll((all) => all.length === 1 && all[0].__first === true)) && (await view.locator('canvas').isVisible()) && (await pose.isVisible())
      await pose.click()
      await rig.mustSee(NEITHER)
      ok(await viewStays(), 'the 3D view and its pose button stay on screen')
      ok((await view.getByText(NEITHER).count()) === 1 && (await rig.reloads().count()) === 1 && (await rig.button('Try again').count()) === 0, 'the message stands in the view, with one "Reload the page" button')
      const notes = inWorkbench ? 'recording lost' : 'lost'
      ok((await rig.notes()) === notes, `it says what a reload does: ${notes} (${await rig.notes()})`)
      for (const [width, height] of [[1440, 900], [320, 640]]) {
        for (const percent of [100, 130]) {
          await page.setViewportSize({ width, height })
          await textSize(page, percent)
          const at = `${width} px, text at ${percent} %`
          const fit = await view.evaluate((v) => {
            const img = v.querySelector('[role=img]')
            let box = v.querySelector('[role=alert]')
            while (box && !box.parentElement.contains(img)) box = box.parentElement
            const [all, drawing, note] = [v, img, box].map((e) => e.getBoundingClientRect())
            const size = (b) => [Math.round(b.width), Math.round(b.height)]
            return { all: size(all), drawing: size(drawing), note: size(note), beside: note.left >= drawing.right - 1, under: note.top >= drawing.bottom - 1, rem: parseFloat(getComputedStyle(document.documentElement).fontSize) }
          })
          // no more than the working joint panel takes in the same place: half the height on a narrow screen, 18rem of the width on a wide one
          const room = width < 640 ? fit.under && fit.note[1] <= fit.all[1] / 2 + 1 && fit.drawing[1] >= fit.all[1] * 0.45 : fit.beside && fit.note[0] <= 18 * fit.rem + 1 && fit.drawing[0] >= fit.all[0] - 18 * fit.rem - 3
          ok(room, `${at}: the message leaves the drawing its room (${JSON.stringify(fit)})`)
          for (const [name, part] of [['the message', page.getByText(NEITHER)], ['the last sentence', page.getByText(SAYS.lost, { exact: true })], ['the button', rig.reloads()]]) ok(await reachable(part, true), `${at}: ${name} can be read or reached whole`)
          ok(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), `${at}: no sideways scroll`)
        }
      }
      await textSize(page, 100)
      for (const time of ['first', 'second']) {
        await pose.click()
        ok(await page.getByText(NEITHER).waitFor({ state: 'detached' }).then(() => true, () => false), `${time} time: posing off removes the message`)
        ok((await viewStays()) && (await pose.getAttribute('aria-pressed')) === 'false', `${time} time: and the 3D view goes on`)
        await pose.click()
        await rig.mustSee(NEITHER)
      }
      ok((await rig.stayed()) && (await page.locator('header').getByText('SAMPLE', { exact: true }).isVisible()), 'the page did not reload by itself, and the header still says SAMPLE')
      if (inWorkbench) return
      rig.missing = []
      ok(await rig.reload(), 'the button reloads the page')
      await pose.click({ timeout: PAGE_READY_MS })
      ok(await view.locator('section[aria-labelledby=pose-heading]').waitFor().then(() => true, () => false), 'with the file back, the joint panel opens after the reload')
    })
  }
}

/** 20.3: the parts that say it where they stand: the recording reader, the zip reader and the GitHub look-up; and a reader that crashes. */
export async function missingReaderCases({ browser, url, check }) {
  const zip = { name: 'robot.zip', mimeType: 'application/zip', buffer: Buffer.from('PK, but not a zip') }
  const chooseZip = async (rig) => {
    await rig.openImport()
    await rig.page.locator('input[type=file]:not([webkitdirectory])').last().setInputFiles(zip)
  }
  const KINDS = [
    ['recording reader', READER, 'recording kept', async (rig) => {
      await rig.openWorkbench()
      await rig.workbenchShows()
      rig.missing = rig.later // the workbench has its own reader by now
      rig.instead = rig.laterInstead
      await rig.chooseRecording()
    }, /The reader for recordings could not start\./],
    ['zip reader', UNZIPPER, 'kept', chooseZip, /The zip could not be unpacked: .*check/],
    ['GitHub look-up', GITHUB, 'kept', async (rig) => {
      await rig.openImport()
      await rig.page.locator('#gh-link').fill('https://github.com/acme/bots/blob/main/urdf/r.urdf')
      await rig.button('Look up').click()
    }, null],
  ]
  for (const [what, file, notes, use, crash] of KINDS) {
    const later = file === READER
    await on(browser, url, check, `no ${what} file`, { missing: later ? [] : [file] }, async (rig, ok) => {
      rig.later = [file]
      rig.laterInstead = []
      await use(rig)
      await failsWell(rig, ok, NEITHER, notes)
      if (later) ok((await rig.page.locator('#topics').innerText()).includes('walk.mcap could not be opened.'), 'the file is named')
      rig.missing = []
      ok(await rig.reload(), 'the button reloads the page')
    })
    if (!crash) continue
    await on(browser, url, check, `${what} that throws`, {}, async (rig, ok) => {
      rig.later = []
      rig.laterInstead = [[file, 'throw new Error("check")']]
      if (!later) rig.instead = rig.laterInstead
      await use(rig)
      ok(await rig.page.getByText(crash).first().waitFor().then(() => true, () => false), "today's words")
      ok((await rig.reloads().count()) === 0, 'no reload button: the file is there')
    })
  }
}

/** 20.4: the button asks the page's server first. If ROCO does not answer, the page with the live robot stays. */
export async function reloadAsksFirstCases({ browser, url, check }) {
  const failed = async (rig, openPart = rig.openWorkbench) => {
    await openPart()
    await rig.mustSee(NEITHER)
    rig.asked.length = 0
  }
  for (const index of ['refused', 500, 'portal']) {
    await on(browser, url, check, `reload with the server answering ${index}`, { missing: [WORKBENCH] }, async (rig, ok) => {
      await failed(rig)
      rig.index = index
      rig.down = true
      const address = rig.page.url()
      for (const time of ['first', 'second']) {
        await rig.reloads().click()
        ok(await rig.sees(STILL_DOWN), `${time} click: it says that the server does not answer`)
        ok(await rig.sees(GOES_ON), `${time} click: and that the robot goes on`)
        ok((await rig.stayed()) && rig.page.url() === address, `${time} click: the page and its address stay (${rig.page.url()})`)
        ok(await rig.reaches(), `${time} click: the robot's new state and a new alert reach the header`)
      }
      ok(rig.asked.length === 2 && rig.asked.every((u) => new URL(u).search === ''), `each click asked once, without the page's query (${rig.asked.join(' ')})`)
      rig.index = 'same'
      rig.down = false
      rig.missing = []
      ok(await rig.reload(), 'with the server back, the same button reloads the page')
      await rig.live()
      await rig.openWorkbench()
      ok(await rig.workbenchShows(), 'and the workbench opens')
    })
  }
  const asking = async (rig, ok, openPart) => {
    await failed(rig, openPart)
    rig.index = 'slow'
    await rig.reloads().click()
    ok(await rig.button('Asking the server…').waitFor().then(() => true, () => false), 'the button says that it asks')
    // forced: Playwright would wait until an aria-disabled button can be used again, and then click too late
    await rig.button('Asking the server…').click({ force: true })
    ok((await rig.button('Asking the server…').count()) === 1, 'it still asks at the second click')
    await sleep(300)
    ok(rig.asked.length === 1, `a second click meanwhile asks nothing (${rig.asked.length})`)
  }
  await on(browser, url, check, 'back to the G1 monitor while the server is asked', { missing: [WORKBENCH] }, async (rig, ok) => {
    await asking(rig, ok)
    await rig.button('G1 monitor').click()
    rig.answer()
    await sleep(1500)
    ok(await rig.stayed(), 'the page does not reload any more')
    ok(await rig.reaches(), "the robot's new state and a new alert reach the header")
  })
  await on(browser, url, check, 'import dialog closed while the server is asked', { missing: [IMPORTER] }, async (rig, ok) => {
    await asking(rig, ok, rig.openImport)
    await rig.page.keyboard.press('Escape')
    ok(await rig.page.getByRole('dialog').waitFor({ state: 'detached' }).then(() => true, () => false), 'Escape closes the dialog')
    rig.answer()
    await sleep(1500)
    ok(await rig.stayed(), 'the page does not reload any more')
    ok(await rig.reaches(), "the robot's new state and a new alert reach the header")
  })
  await on(browser, url, check, 'reload with the server down while the sample plays', { missing: [WORKBENCH], query: '?demo=1' }, async (rig, ok) => {
    await failed(rig)
    rig.index = 'refused'
    rig.down = true
    const address = rig.page.url()
    await rig.reloads().click()
    ok(await rig.sees(STILL_DOWN), 'it says that the server does not answer')
    ok(await rig.sees(AS_BEFORE), 'and that the page goes on as before')
    ok(!(await rig.page.getByText(GOES_ON, { exact: true }).isVisible()), 'it speaks of no robot: there is none')
    ok((await rig.stayed()) && rig.page.url() === address, `the page and its address stay (${rig.page.url()})`)
    ok(await rig.page.locator('header').getByText('SAMPLE', { exact: true }).isVisible(), 'the header still says SAMPLE')
  })
  await on(browser, url, check, 'another bridge while the server is asked', { missing: [WORKBENCH] }, async (rig, ok) => {
    await asking(rig, ok)
    await rig.connectTo('ws://other.bridge.test:8765/?token=SECRET')
    rig.answer()
    ok(await rig.sees(SAYS.reenter), 'the new sentence shows')
    await sleep(1000)
    ok((await rig.stayed()) && !rig.page.url().includes('SECRET'), 'the page does not reload before it was read')
  })
}

/** 20.5: the reload comes back to the same bridge, and a secret in a typed address goes nowhere. */
export async function reloadAddressCases({ browser, url, check }) {
  const other = 'ws://other.bridge.test:9000'
  await on(browser, url, check, 'reload with a plain typed address', { missing: [WORKBENCH] }, async (rig, ok) => {
    await rig.connectTo(other)
    await rig.openWorkbench()
    await rig.mustSee(NEITHER)
    ok((await rig.notes()) === 'recording kept', `nothing to enter again (${await rig.notes()})`)
    ok(await rig.reload(), 'the button reloads the page')
    await rig.live()
    ok(new URL(rig.page.url()).searchParams.get('ws') === other && rig.sockets.at(-1).startsWith(other), `the page is on that bridge again (${rig.sockets.at(-1)})`)
  })
  for (const [what, typed] of [
    ['a token', `${other}/?token=SECRET`],
    ['a login', `${other.replace('//', '//user:SECRET@')}/`], // written whole, the privacy scan takes it for an email address
  ]) {
    await on(browser, url, check, `reload with ${what} in the typed address`, { missing: [WORKBENCH] }, async (rig, ok) => {
      const address = rig.page.url()
      await rig.connectTo(typed)
      await rig.openWorkbench()
      await rig.mustSee(NEITHER)
      ok((await rig.notes()) === 'reenter recording kept', `it says before the click that the address must be entered again (${await rig.notes()})`)
      ok(await rig.reload(), 'the button reloads the page')
      await rig.live()
      ok(rig.page.url() === address, "the page's address is unchanged")
      ok(rig.sockets.at(-1) === BRIDGE, `the page is on the bridge of its address (${rig.sockets.at(-1).replace('SECRET', '…')})`)
      const kept = await rig.page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, history.state]))
      ok(![...rig.requests, ...rig.said, kept].some((t) => t.includes('SECRET')), "the secret is in no request to the page's server, no message of ROCO and no storage")
    })
  }
  const own = `${BRIDGE}?token=SECRET`
  await on(browser, url, check, "reload with a token in the page's own address", { missing: [WORKBENCH], ws: own }, async (rig, ok) => {
    const address = rig.page.url()
    await rig.openWorkbench()
    await rig.mustSee(NEITHER)
    ok((await rig.notes()) === 'recording kept', `nothing to enter again (${await rig.notes()})`)
    ok(await rig.reload(), 'the button reloads the page')
    await rig.live()
    ok(rig.page.url() === address && rig.sockets.at(-1) === own, 'the page is on the same bridge again')
    ok(rig.asked.length > 0 && !rig.asked.some((u) => u.includes('SECRET')) && !rig.said.some((t) => t.includes('SECRET')), 'the question to the server and the messages of ROCO leave the token out')
  })
}

/** 20.6: each sentence shows when it applies, and only then. */
export async function reloadSentenceCases({ browser, url, check }) {
  for (const ui of [{ sound: true }, { speech: true }]) {
    await on(browser, url, check, `${Object.keys(ui)[0]} on`, { missing: [WORKBENCH], ui }, async (rig, ok) => {
      await rig.openWorkbench()
      await failsWell(rig, ok, NEITHER, 'sound recording kept')
    })
  }
  await on(browser, url, check, 'an imported robot', { missing: [WORKBENCH] }, async (rig, ok) => {
    await rig.openImport()
    await rig.page.locator('input[type=file]:not([webkitdirectory])').last().setInputFiles({ name: 'box.urdf', mimeType: 'text/xml', buffer: Buffer.from(BOX) })
    ok(await rig.page.getByText(/Imported box bot/).waitFor().then(() => true, () => false), 'the robot is imported')
    await rig.page.keyboard.press('Escape')
    await rig.page.getByRole('dialog').waitFor({ state: 'detached' })
    await rig.openWorkbench()
    await rig.mustSee(NEITHER)
    ok((await rig.notes()) === 'robot recording kept', `it must be imported again (${await rig.notes()})`)
  })
  await on(browser, url, check, 'the import dialog over the workbench', { missing: [IMPORTER] }, async (rig, ok) => {
    await rig.openWorkbench()
    await rig.workbenchShows()
    await rig.openImport()
    await failsWell(rig, ok, NEITHER, 'recording kept')
  })
  await on(browser, url, check, 'the sample', { missing: [WORKBENCH], query: '?demo=1' }, async (rig, ok) => {
    await rig.openWorkbench()
    await rig.mustSee(NEITHER)
    ok((await rig.notes()) === 'recording lost', `marks made on it are lost (${await rig.notes()})`)
    ok(await rig.page.locator('header').getByText('SAMPLE', { exact: true }).isVisible(), 'the header still says SAMPLE')
  })
}

/** 20.7: the way back to the G1 monitor on a narrow window, where the toolbar has no button for it: a missing file, and any other error. */
export async function backToMonitorCases({ browser, url, check }) {
  for (const [kind, options, says] of [
    ['a missing file', { missing: [WORKBENCH] }, NEITHER],
    ['a workbench that throws', {}, 'The topic workbench failed to start: check'],
  ]) {
    for (const width of [320, 640]) {
      await on(browser, url, check, `${kind}, ${width} px`, { ...options, ui: { sound: true } }, async (rig, ok) => {
        const { page } = rig
        if (!options.missing) rig.instead = [[WORKBENCH, 'export default function Broken() { throw new Error("check") }']]
        await rig.openWorkbench()
        await rig.mustSee(says)
        ok((await rig.button('Try again').count()) === (options.missing ? 0 : 1), `"Try again" only where it can help (${await rig.button('Try again').count()})`)
        await page.setViewportSize({ width, height: 560 })
        ok(await page.locator('button[data-action=topics]').isHidden(), "the toolbar's own button is hidden")
        for (const percent of [100, 130]) {
          await textSize(page, percent)
          const texts = [says, ...(options.missing ? [SAYS.sound, SAYS.recording, SAYS.kept] : [])]
          for (const [name, at] of [...texts.map((t) => [String(t), page.getByText(t, { exact: true }).first()]), ['G1 monitor', rig.button('G1 monitor')]]) {
            ok(await reachable(at), `text at ${percent} %: "${name}" can be read or reached whole`)
          }
          ok(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), `text at ${percent} %: no sideways scroll`)
        }
        await rig.button('G1 monitor').click()
        ok(await page.locator('#workspace-panel').waitFor().then(() => true, () => false), 'the button brings back the G1 monitor')
        ok(await rig.reaches(), "the robot's new state and a new alert reach the header")
      })
    }
  }
}

/** 20.8: the topic decoder's file is missing, or the decoder stops: the same message and button as for the other parts, with the page's server up and down. */
export async function decoderStoppedCases({ browser, url, check }) {
  const STOPPED = 'The topic decoder stopped; reload the page to restart it.'
  const DIES = 'onmessage = () => { throw new Error("check") }'
  for (const [kind, break_, up, down] of [
    ['no decoder file', { missing: [READER] }, NEITHER, UNREACHABLE],
    ['a decoder that stops', { instead: [[READER, DIES]] }, STOPPED, STOPPED],
  ]) {
    await on(browser, url, check, `${kind}, server up`, {}, async (rig, ok) => {
      Object.assign(rig, break_)
      await rig.openWorkbench()
      await failsWell(rig, ok, up, 'recording kept')
      ok(await rig.workbenchShows(), 'the workbench stays')
      ok(!(await rig.page.getByRole('list', { name: 'Notes from the bridge' }).isVisible()), 'it is not said a second time in the notes')
      Object.assign(rig, { missing: [], instead: [] })
      ok(await rig.reload(), 'the button reloads the page')
      await rig.live()
      await rig.openWorkbench()
      ok(await rig.sees(/^Connected to .* 1 topics listed\.$/), 'with the file back, the workbench lists the topics after the reload')
      ok((await rig.reloads().count()) === 0, 'and has no message')
    })
    await on(browser, url, check, `${kind}, server down`, {}, async (rig, ok) => {
      Object.assign(rig, break_, { index: 'refused', down: true })
      await rig.openWorkbench()
      await failsWell(rig, ok, down, 'recording kept')
      const address = rig.page.url()
      await rig.reloads().click()
      ok(await rig.sees(STILL_DOWN), 'the button says that the server does not answer')
      ok(await rig.sees(GOES_ON), 'and that the robot goes on')
      ok((await rig.stayed()) && rig.page.url() === address, `the page and its address stay (${rig.page.url()})`)
      ok(await rig.reaches(), "after the click too, the robot's new state and a new alert reach the header")
      Object.assign(rig, { index: 'same', down: false, missing: [], instead: [] })
      ok(await rig.reload(), 'with the server back, the same button reloads the page')
    })
  }
  // the reader for a recording is the same file: both messages would stand on the page
  await on(browser, url, check, 'no decoder file, and a recording is chosen', { missing: [READER] }, async (rig, ok) => {
    await rig.openWorkbench()
    await rig.mustSee(NEITHER)
    await rig.chooseRecording()
    ok(await rig.page.locator('#topics').getByText('walk.mcap could not be opened.').waitFor().then(() => true, () => false), 'the file is named')
    ok((await rig.page.getByText(NEITHER).count()) === 1 && (await rig.reloads().count()) === 1, 'one message and one button for the two')
  })
  // the bridge's decoder and the reader load; the third use of the file is the recording's own decoder
  await on(browser, url, check, "a recording's decoder that stops", {}, async (rig, ok) => {
    let uses = 0
    await rig.page.route(READER, (route) => (++uses < 3 ? route.fallback() : route.fulfill({ status: 200, contentType: 'text/javascript', body: DIES })))
    await rig.openWorkbench()
    await rig.workbenchShows()
    await rig.chooseRecording()
    await failsWell(rig, ok, STOPPED, 'recording kept')
    ok(uses === 3, `the file was asked for 3 times (${uses})`)
    await rig.button('Close the recording').click()
    ok(await rig.page.getByText(STOPPED).waitFor({ state: 'detached' }).then(() => true, () => false), "the message goes with the recording: the bridge's decoder runs")
  })
}
