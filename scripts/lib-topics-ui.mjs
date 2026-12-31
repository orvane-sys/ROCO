// What the page checks (layout and accessibility) share to reach the topic workbench: an MCAP file made with the workbench's own
// test writer, a fake v2 bridge with a long topic list, and pages that open the start screen, the live list or a recording.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { McapWriter } from '@mcap/core'
import { rolldown } from 'rolldown'
import { FakeV2Bridge, attachRoute, encodeBatch, g1Frame, g1Motor } from './lib-fake-v2.mjs'
import { PAGE_READY_MS, REPORT_XACRO, guardCsp } from './lib-browser.mjs'

export const BRIDGE = 'ws://bridge.test:8765/'

let cached
/** The harness (the workbench's modules plus the CDR writer), an MCAP file of 3 topics, and 40 channels for the fake bridge. */
export async function fixtures() {
  if (cached) return cached
  const b = await rolldown({ input: fileURLToPath(new URL('./topics-harness.ts', import.meta.url)), logLevel: 'silent', transform: { define: { 'import.meta.env.BASE_URL': '"/"' } } })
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
  cached = { T, hello, sample, mcap: Buffer.from(await T.makeMcap({ count: 300 })), channels }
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
export const newBridge = async (channels, over = {}) => new FakeV2Bridge({ protocols: [1, 2], channels, helloExtra: { ...(await fixtures()).hello, ...over } })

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

const HEADER_MSGS = `${SEP}MSG: std_msgs/Header\nbuiltin_interfaces/Time stamp\nstring frame_id\n${SEP}MSG: builtin_interfaces/Time\nint32 sec\nuint32 nanosec\n`
export const JOINT_SCHEMA = `std_msgs/Header header\nstring[] name\nfloat64[] position\nfloat64[] velocity\nfloat64[] effort\n${HEADER_MSGS}`
export const JOINT_TOPIC = '/joint_states'
export const TF_TOPIC = '/tf'
const TF_SCHEMA = `geometry_msgs/TransformStamped[] transforms\n${SEP}MSG: geometry_msgs/TransformStamped\nstd_msgs/Header header\nstring child_frame_id\n${HEADER_MSGS}`
const HEADER_NOW = { stamp: { sec: 1000, nanosec: 0 }, frame_id: '' }

/**
 * The workbench on a fake bridge with a JointState topic that has the 29 joints of the G1 (the first two of the model changed places),
 * a second JointState topic, a TF topic and an Odometry topic. `send(angles)` publishes one JointState: `angles` is joint → radians,
 * and a joint it does not name is sent as 0. `source: 'replay'` makes the bridge one that plays a recording, so posing by hand is offered.
 * `limits` changes what the bridge says of the robot.
 */
export async function openMapping(browser, url, width, height, theme, { choose = true, source = 'sim', limits } = {}) {
  const { T, hello } = await fixtures()
  const model = T.G1_29DOF_PROFILE.joints.map((j) => j.id)
  const names = [model[1], model[0], ...model.slice(2)]
  const chan = (id, topic, type, schema) => ({ id, topic, type, schema, rateHz: 20 })
  const fake = await newBridge([
    chan(1, JOINT_TOPIC, 'sensor_msgs/msg/JointState', JOINT_SCHEMA),
    chan(2, '/arm/joint_states', 'sensor_msgs/msg/JointState', JOINT_SCHEMA),
    chan(3, TF_TOPIC, 'tf2_msgs/msg/TFMessage', TF_SCHEMA),
    chan(4, '/odom', 'nav_msgs/msg/Odometry', JOINT_SCHEMA),
  ], { source, limits: { ...hello.limits, ...limits } })
  const page = await openLive(browser, url, width, height, fake, theme)
  const rig = { page, fake, model, names }
  const subscribed = async (channel) => {
    for (let i = 0; i < 100 && !fake.clients.some((c) => !c.closed && [...c.subs.values()].some((s) => s.channel === channel)); i++) await sleep(30)
  }
  // the bridge's clock runs like a real one: with a fixed step per message, a pause between two messages would look like late data
  const started = performance.now()
  const nextNs = () => BASE_NS + BigInt(Math.round((performance.now() - started) * 1e6))
  rig.send = async (angles = {}, topic = JOINT_TOPIC, list = names) => {
    fake.publish(topic, T.encode(JOINT_SCHEMA, { header: HEADER_NOW, name: list, position: list.map((n) => angles[n] ?? 0), velocity: [], effort: [] }), nextNs())
    await sleep(60)
  }
  rig.sendFrames = async (frames) => {
    fake.publish(TF_TOPIC, T.encode(TF_SCHEMA, { transforms: frames.map((f) => ({ header: HEADER_NOW, child_frame_id: f })) }), nextNs())
    await sleep(60)
  }
  rig.topic = page.getByRole('combobox', { name: 'Joint topic' })
  rig.pick = async (topic, channel) => {
    await page.locator('label', { hasText: /^Joint topic/ }).locator('select').selectOption(topic)
    if (channel) await subscribed(channel)
  }
  if (choose) {
    await rig.pick(JOINT_TOPIC, 1)
    await rig.send()
    await page.getByText('All 29 joints are linked to the topic.').waitFor({ timeout: 10000 }).catch(() => {})
  }
  return rig
}

const PLAY_START_NS = 1_700_000_000n * 1000000000n
/** The recording of `playable`: 20 s. `x` of /fast and /slow is the second of the recording, so a value on the page says which moment it shows. */
export const PLAY = { seconds: 20, gapFrom: 10, gapTo: 13, fast: '/fast', slow: '/slow', bend: 0.1 }
const playables = new Map()
/**
 * A recording to play: joint states at 50 Hz (left knee = 0.1 rad per second, silent from 10 to 13 s), /fast at 200 Hz and /slow every 2 s.
 * `summary: false` leaves out the index, so the page has to read the whole file; `padMb` adds that much of a topic of raw bytes.
 */
export async function playable({ summary = true, padMb = 0 } = {}) {
  const key = `${summary} ${padMb}`
  if (playables.has(key)) return playables.get(key)
  const { T } = await fixtures()
  const parts = []
  let at = 0n
  const writable = {
    position: () => at,
    write: async (b) => {
      parts.push(Buffer.from(b))
      at += BigInt(b.length)
    },
  }
  const w = new McapWriter({ writable, useStatistics: summary, useSummaryOffsets: summary, useChunkIndex: summary, useMessageIndex: summary, chunkSize: 65536 })
  await w.start({ profile: 'ros2', library: 'check-topics-ui' })
  const channel = async (topic, name, schema) => w.registerChannel({ topic, schemaId: await w.registerSchema({ name, encoding: 'ros2msg', data: new TextEncoder().encode(schema) }), messageEncoding: 'cdr', metadata: new Map() })
  const joints = await channel(JOINT_TOPIC, 'sensor_msgs/msg/JointState', JOINT_SCHEMA)
  const fast = await channel(PLAY.fast, 'check/X', T.FIXTURE_SCHEMA)
  const slow = await channel(PLAY.slow, 'check/X', T.FIXTURE_SCHEMA)
  const pad = padMb ? await channel('/pad', 'check/Raw', 'uint8[] data\n') : null
  const block = pad && T.encode('uint8[] data\n', { data: new Uint8Array(Math.round((padMb * 1048576) / (PLAY.seconds * 10))).fill(3) })
  const names = T.G1_29DOF_PROFILE.joints.map((j) => j.id)
  const add = (channelId, i, data) => w.addMessage({ channelId, sequence: i, logTime: PLAY_START_NS + BigInt(i) * 5000000n, publishTime: PLAY_START_NS + BigInt(i) * 5000000n, data })
  for (let i = 0; i <= PLAY.seconds * 200; i++) {
    const t = i / 200
    if (i % 4 === 0 && !(t > PLAY.gapFrom && t < PLAY.gapTo)) {
      const position = names.map((n) => (n === 'left_knee_joint' ? t * PLAY.bend : 0))
      await add(joints, i, T.encode(JOINT_SCHEMA, { header: HEADER_NOW, name: names, position, velocity: [], effort: [] }))
    }
    const x = T.encode(T.FIXTURE_SCHEMA, { x: t })
    await add(fast, i, x)
    if (i % 400 === 0) await add(slow, i, x)
    if (pad && i % 20 === 0) await add(pad, i, block)
  }
  await w.end()
  const file = Buffer.concat(parts)
  playables.set(key, file)
  return file
}

const sideways = (page, root = 'body') =>
  page.evaluate((root) => {
    const off = [...document.querySelectorAll(`${root} *`)].filter((e) => e.getClientRects().length > 0 && e.getBoundingClientRect().right > innerWidth + 1 && !e.closest('[class*=overflow-x]') && !e.closest('canvas') && getComputedStyle(e).position !== 'absolute')
    return { page: document.documentElement.scrollWidth > innerWidth, main: (document.querySelector('main')?.scrollWidth ?? 0) > (document.querySelector('main')?.clientWidth ?? 0), first: off[0] ? `${off[0].tagName} "${off[0].textContent.slice(0, 30)}" .${String(off[0].className).slice(0, 50)}` : '' }
  }, root)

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
  await g1TopicCases({ browser, url, check })
}

/** The G1 frame as a topic: known frames give their values in the list, the search, the inspector and the plot (check-layout, section 13). */
async function g1TopicCases({ browser, url, check }) {
  const F = await fixtures()
  const names = F.T.G1_29DOF_PROFILE.joints.map((j) => j.id)
  const notIn23 = ['waist_roll_joint', 'waist_pitch_joint', ...['left', 'right'].flatMap((s) => [`${s}_wrist_pitch_joint`, `${s}_wrist_yaw_joint`])]
  const fake = await newBridge(F.channels.slice(1, 2))
  const page = await openLive(browser, url, 1440, 900, fake, 'dark')
  let sent = 0
  /** Sends a frame 100 ms of bridge time after the last one. Its tick is its number. */
  const send = (o) => {
    sent++
    const batch = encodeBatch([{ sub: 0, ns: BASE_NS + BigInt(sent) * 100000000n, payload: g1Frame(sent, o) }])
    for (const c of fake.v2clients()) fake.binary(c, batch)
  }
  const appears = (loc) => loc.first().waitFor({ timeout: 10000 }).then(() => true, () => false)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const series = (path) => page.locator(`[data-series="G1 frame|${path}"] [data-latest]`)
  /** Waits until the inspector shows every one of these values; answers with what it shows at the end. */
  const inspected = async (want) => {
    const read = () => page.evaluate((paths) => paths.map((p) => document.querySelector(`[data-value="${p}"]`)?.textContent ?? 'missing'), Object.keys(want))
    const right = JSON.stringify(Object.values(want).map(String))
    const until = Date.now() + 10000
    while (JSON.stringify(await read()) !== right && Date.now() < until) await sleep(30)
    const got = JSON.stringify(await read())
    return { ok: got === right, got }
  }
  const motor = (joint, i, k) => Object.fromEntries(Object.entries(g1Motor(i, k)).map(([f, v]) => [`joints.${joint}.${f}`, v]))
  try {
    check((await page.locator('table tbody tr').count()) === 1, 'G1 topic: not in the list before the bridge sent a frame')
    send()
    const row = page.locator('table tbody tr', { has: button('Show G1 frame') })
    check((await appears(row)) && /Unitree LowState_/.test(await row.innerText()), 'G1 topic: in the list with its type')

    await button('Show G1 frame').click()
    check((await inspected({ tick: 1 })).ok, 'G1 topic: the frame that came before it was shown is in the inspector')

    // the search finds a joint by words, and plots it
    await page.locator('#field-search').fill('left knee joint q')
    check(await appears(button('Plot G1 frame joints.left_knee_joint.q')), 'G1 topic: the field search finds the angle of the left knee')
    await button('Plot G1 frame joints.left_knee_joint.q').click()
    await page.locator('#field-search').fill('G1 frame base yaw')
    await button('Plot G1 frame base.yaw').click()

    // the inspector: the general values, and three joints at their own motors
    check(await appears(button('joints, 29 fields')), 'G1 topic: the inspector shows 29 joints')
    for (const b of ['imu, 4 fields', 'imu.quaternion, 4 items', 'base, 6 fields', 'joints, 29 fields', 'joints.left_hip_pitch_joint, 4 fields', 'joints.left_knee_joint, 4 fields', 'joints.right_wrist_yaw_joint, 4 fields']) await button(b).click()
    send()
    send({ k: 1, base: [1.5, -2.5, 0.75] })
    const all = await inspected({
      tick: 3,
      mode_machine: 5,
      'imu.quaternion[0]': 1,
      'imu.quaternion[3]': 0.75,
      'imu.temperature': 41,
      'base.x': 1.5,
      'base.z': 0.75,
      'base.yaw': 3,
      ...motor('left_hip_pitch_joint', 0, 1),
      ...motor('left_knee_joint', names.indexOf('left_knee_joint'), 1),
      ...motor('right_wrist_yaw_joint', 28, 1),
    })
    check(all.ok, `G1 topic: the inspector shows the values of the frame (${all.got})`)
    check((await button('Copy ros2 topic echo for G1 frame').count()) === 0, 'G1 topic: no ROS 2 command to copy, because it is no ROS 2 topic')

    // the plot: from the first frames to the last, in degrees as for every angle
    const drawn = (path, latest) => page.waitForFunction(([p, v]) => Math.abs(Number(document.querySelector(`[data-series="G1 frame|${p}"] [data-latest]`)?.dataset.latest) - v) < 1e-6, [path, latest], { timeout: 10000 }).then(() => true, () => false)
    const knee = [0, 1].map((k) => (g1Motor(names.indexOf('left_knee_joint'), k).q * 180) / Math.PI)
    check((await drawn('joints.left_knee_joint.q', knee[1])) && Math.abs(Number(await series('joints.left_knee_joint.q').getAttribute('data-min')) - knee[0]) < 1e-6, `G1 topic: the plot of the knee goes from ${knee[0].toFixed(3)} to ${knee[1].toFixed(3)} degrees (${await series('joints.left_knee_joint.q').getAttribute('data-latest')})`)
    check(await drawn('base.yaw', (3 * 180) / Math.PI), `G1 topic: the plot of the yaw is at 3 rad (${await series('base.yaw').getAttribute('data-latest')})`)
    for (const [w, h] of [
      [390, 844],
      [768, 1024],
      [1440, 900],
    ]) {
      await page.setViewportSize({ width: w, height: h })
      const s = await sideways(page)
      check(!s.page && !s.main && !s.first, `G1 topic, ${w}x${h}: nothing runs off the side (${s.first})`)
    }

    // the G1 with 23 joints: the six it does not have are nowhere
    send({ mode: 4 })
    check(await appears(button('joints, 23 fields')), 'G1 topic, 23 joints: the inspector shows 23 joints')
    const small = await inspected({ tick: 4, mode_machine: 4, ...motor('left_knee_joint', names.indexOf('left_knee_joint'), 0), ...motor('left_hip_pitch_joint', 0, 0) })
    check(small.ok, `G1 topic, 23 joints: with their values (${small.got})`)
    const listed = await page.getByRole('button', { name: /^joints\..*, 4 fields$/ }).evaluateAll((l) => l.map((b) => b.getAttribute('aria-label').slice(7, -10)))
    check(JSON.stringify(listed) === JSON.stringify(names.filter((n) => !notIn23.includes(n))), `G1 topic, 23 joints: no wrist pitch, wrist yaw, waist roll or waist pitch (${listed.length} joints)`)
    await page.locator('#field-search').fill('wrist')
    check((await appears(button('Plot G1 frame joints.left_wrist_roll_joint.q'))) && (await page.getByRole('button', { name: /^Plot G1 frame joints\.(left|right)_wrist_(pitch|yaw)/ }).count()) === 0, 'G1 topic, 23 joints: the search finds the wrist roll and not the wrist pitch or yaw')

    // a robot type this page does not know: the motors by number, and it says so
    send({ mode: 77 })
    check(await appears(button('joints, 35 fields')), 'G1 topic, unknown type: the inspector shows 35 motors')
    await button('joints.motor_34, 4 fields').click()
    const unknown = await inspected({ tick: 5, mode_machine: 77, ...motor('motor_34', 34, 0) })
    check(unknown.ok, `G1 topic, unknown type: motor 34 has its values (${unknown.got})`)
    check(await appears(page.getByText('This page does not know the robot type in the G1 frame (mode_machine 77), so its joints are listed as motor_0 to motor_34.')), 'G1 topic, unknown type: a note says so')

    const asked = fake.allFrames().filter((f) => f.type !== 'hello')
    check(asked.length === 0 && fake.badFrames().length === 0, `G1 topic: the page asked the bridge for nothing (${JSON.stringify(asked)})`)
    check(page.errors.length === 0, `G1 topic: no page errors (${page.errors[0] ?? ''})`)
  } finally {
    await page.close()
  }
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
      await series('nested.a').first().waitFor({ timeout: 5000 }).catch(() => {})
      check((await page.locator('li[data-series]').count()) === 3 && (await series('nested.a').count()) === 1, `plot: a click on a nested number adds a third series (${await page.locator('li[data-series]').count()})`)
      await page.getByRole('button', { name: /^Remove .*nested\.a/ }).click()
      await series('nested.a').first().waitFor({ state: 'detached', timeout: 5000 }).catch(() => {})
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
  const importFile = (name, text) => menu.locator('input[type=file][accept*=json]').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(text) })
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
        // the plot shows them one update later
        for (const end = Date.now() + 5000; Date.now() < end && (await heldNow()) < 10; ) await sleep(40)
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
 * check-layout: a topic that moves the 3D model. A topic is never chosen for the person; the match, the order of the joints and the
 * reason a joint stands still are said; the 3D view says which topic moves it, and posing by hand wins over the topic; the mapping is
 * saved, exported and imported whole; a bad file changes nothing; a silent topic is not shown as moving; nothing runs off the side.
 */
const STORE = 'roco.mapping.v1'
/** The 3D view without its lowest strip: the badge there has its own checks, and its text changes while the robot stands still. */
const picture = async (view) => {
  await view.scrollIntoViewIfNeeded()
  const { x, y, width, height } = await view.boundingBox()
  return view.page().screenshot({ clip: { x, y, width, height: height - 48 } })
}
/** A picture that has settled: the same one twice, 250 ms apart. A software renderer under load can be late by more than a fixed wait. */
const settled = async (view) => {
  await sleep(400)
  let last = await picture(view)
  for (const end = Date.now() + 8000; Date.now() < end; ) {
    await sleep(250)
    const next = await picture(view)
    if (next.equals(last)) return next
    last = next
  }
  return last
}
/** The controls of the mapping section on a page. */
const partsOf = (page) => {
  const box = page.locator('section', { has: page.getByRole('heading', { name: 'Move the 3D model with a topic' }) })
  const label = (re) => box.locator('label', { hasText: re })
  const rowOf = (joint) => box.locator('tbody tr', { has: page.getByRole('rowheader', { name: joint, exact: true, includeHidden: true }) })
  return {
    box,
    btn: (name) => box.getByRole('button', { name, exact: true }),
    joint: label(/^Joint(?! topic)/).locator('select'),
    reads: label(/^reads/).locator('select'),
    reversed: label(/^Reversed/).locator('input'),
    offset: label(/^Offset/).locator('input'),
    view: box.getByRole('img', { name: /^3D view/ }),
    badge: async () => (await box.locator('[role=status] span').allInnerTexts()).join('|'),
    /** Waits until the badge says exactly this. A topic counts as silent after 2 s, so for "From topic" send a message first. */
    says: (text) => box.locator('[role=status] span').getByText(text, { exact: true }).waitFor({ timeout: 5000 }).then(() => true, () => false),
    say: () => box.locator(':scope > p[role=status]').innerText({ timeout: 3000 }).catch(() => ''),
    /** Waits for a text in the section; false when it does not come. */
    sees: (text, timeout = 8000) => box.getByText(text).first().waitFor({ timeout }).then(() => true, () => false),
    row: (joint) => rowOf(joint).locator('td').allTextContents(),
    /** Waits until the table has this value for the joint (the table is closed, so it is not "visible"). */
    shows: (joint, value) => rowOf(joint).locator('td', { hasText: value }).waitFor({ state: 'attached', timeout: 5000 }).then(() => true, () => false),
    stored: () => page.evaluate((k) => localStorage.getItem(k), STORE),
    importFile: (name, text) => box.locator('input[type=file][accept*=json]').setInputFiles({ name, mimeType: 'application/json', buffer: Buffer.from(text) }),
    loaded: async () => {
      const ok = await page.waitForFunction(() => /Loading/.test(document.querySelector('#topics')?.textContent ?? '') === false && !!document.querySelector('#topics canvas'), null, { timeout: 30000 }).then(() => true, () => false)
      await sleep(700) // the pose reaches the view in two short steps, and the light settles
      return ok
    },
  }
}

export async function topicsMappingCases({ browser, url, check }) {
  const F = await fixtures()
  const ALL = 'All 29 joints are linked to the topic.'
  const FROM = `From topic ${JOINT_TOPIC}`
  const LAST = `Last values from topic ${JOINT_TOPIC}`
  /** Sends the first frames of the sample recording to the page's own socket, as the bridge sends the G1's. */
  const g1Data = async (r, n) => {
    const own = r.fake.clients.find((c) => !c.welcomed && !c.closed)
    for (const f of F.sample.play.filter((x) => x.bytes).slice(0, n)) {
      own.transport.send(Buffer.from(f.bytes))
      await sleep(15)
    }
  }
  // a to l. the whole way on one page
  const flow = async () => {
    const rig = await openMapping(browser, url, 1440, 900, 'dark', { choose: false })
    const { page, fake, model } = rig
    const p = partsOf(page)
    const subs = () => fake.clients.filter((c) => c.welcomed && !c.closed).flatMap((c) => [...c.subs.values()].map((s) => s.channel))
    const [first, second] = model
    let exported = ''
    let savedText = null
    try {
      // a. nothing is chosen for the person
      check((await p.box.count()) === 1, 'mapping: the section shows in the live view')
      check((await rig.topic.inputValue()) === '' && subs().length === 0, `mapping: no topic is chosen by itself, and none is subscribed (${subs()})`)
      check((await rig.topic.locator('option').allInnerTexts()).join('|') === 'None|/arm/joint_states|/joint_states|/tf', `mapping: the list holds the topics that name joints or frames (${(await rig.topic.locator('option').allInnerTexts()).join('|')})`)
      check(await p.sees('For the base of the robot: /odom. ROCO does not move the base from a topic yet.', 1000), 'mapping: the odometry topic is named for the base, and the page says it is not driven')
      check((await p.box.locator('canvas').count()) === 0 && (await p.stored()) === null, 'mapping: no 3D view and nothing stored before a mapping is used')

      // b. a chosen topic is matched and explained, but moves nothing until the person says so
      await rig.pick(JOINT_TOPIC, 1)
      check(await p.sees('The topic has no data yet.'), 'mapping: before the first message the page says the topic has no data yet')
      await rig.send()
      check(await p.sees(ALL), 'mapping: the 29 joints of the G1 are matched, all of them')
      check(await p.sees('Joints: 29 of 29 linked', 1000), 'mapping: the heading of the joint table says how many are linked, not that they move')
      check(await p.sees(`Moved: ${first}, ${second}. The mapping goes by joint, so the 3D model is right; a program that reads the joints by number is not.`, 1000), 'mapping: the order audit names the two joints that changed places')
      const cells = await p.box.locator('tbody tr').evaluateAll((trs) => trs.map((t) => t.children[3].textContent))
      check(cells.length === 29 && cells[0] === '1 (moved)' && cells[1] === '0 (moved)' && cells.filter((c) => c.includes('moved')).length === 2 && cells[2] === '2', `mapping: the table marks those two and no other (${cells.slice(0, 4)})`)
      check((await p.box.locator('canvas').count()) === 0 && (await p.stored()) === null, 'mapping: choosing a topic neither moves the model nor saves')

      // c. in use: the view says where the pose comes from, and shows it
      await p.btn('Use this mapping').click()
      check(await p.loaded(), 'mapping: the 3D view loads')
      await rig.send()
      check(await p.says(FROM), `mapping: the view says it is moved by the topic (${await p.badge()})`)
      check((await p.say()).trim() === `The 3D model moves with ${JOINT_TOPIC}. The mapping is saved for this model.`, `mapping: using it says so (${await p.say()})`)
      const all = JSON.parse((await p.stored()) ?? '{}')
      const key = Object.keys(all)[0]
      check(Object.keys(all).length === 1 && all[key]?.topic === JOINT_TOPIC && all[key]?.joints.length === 29, 'mapping: one mapping with 29 joints is stored under the model')
      const still = await settled(p.view)
      check((await picture(p.view)).equals(still), 'mapping: with no new message the picture stands still')
      await rig.send({ left_knee_joint: 1.2 })
      const bent = await settled(p.view)
      check(!bent.equals(still), 'mapping: a new angle in the topic changes the picture')
      check(await p.shows('left_knee_joint', '1.200 rad'), `mapping: the table shows the value (${await p.row('left_knee_joint')})`)
      await rig.send()
      check((await settled(p.view)).equals(still), 'mapping: the old angle gives exactly the old picture back')
      check((await p.box.getByRole('button', { name: 'Pose joints' }).count()) === 0, 'mapping: with a live robot there is no posing by hand')

      // d. one joint reversed and shifted: stored at once, and shown as computed
      await p.joint.selectOption('left_knee_joint')
      await p.reversed.check()
      await p.offset.fill('0.5')
      await p.offset.press('Tab')
      const changed = JSON.parse((await p.stored()) ?? '{}')[key]?.joints.find((j) => j.joint === 'left_knee_joint')
      check(changed?.sign === -1 && changed?.offset === 0.5 && changed?.unit === 'rad', `mapping: a change while in use is stored at once (${JSON.stringify(changed)})`)
      await rig.send({ left_knee_joint: 0.2 })
      check(await p.shows('left_knee_joint', '0.300 rad'), `mapping: reversed and shifted by 0.5, 0.2 is read as 0.3 (${await p.row('left_knee_joint')})`)
      savedText = await p.stored()

      // e. export, a change, import: the same mapping comes back
      {
        const [dl] = await Promise.all([page.waitForEvent('download'), p.btn('Export mapping').click()])
        exported = readFileSync(await dl.path(), 'utf8')
        check(new RegExp(`^roco_mapping_${key}_\\d{8}_\\d{4}\\.json$`).test(dl.suggestedFilename()), `mapping: the export is named for the model and the time (${dl.suggestedFilename()})`)
        check(JSON.stringify(JSON.parse(exported)) === JSON.stringify(JSON.parse(savedText)[key]), 'mapping: the exported file is the stored mapping')
        await p.btn('Suggest again').click()
        const back = JSON.parse(await p.stored())[key].joints.find((j) => j.joint === 'left_knee_joint')
        check(back.sign === 1 && back.offset === 0, 'mapping: Suggest again puts the suggested mapping back')
        await p.importFile('m.json', exported)
        check(await p.sees('Imported the mapping, replacing the saved one. It is in use.'), `mapping: the import says it replaced the saved one (${await p.say()})`)
        check((await p.stored()) === savedText, 'mapping: export then import gives exactly the stored text from before')
      }

      // f. a file that is not good changes nothing, and says why
      {
        await page.evaluate(() => {
          window.__texts = 0
          const o = File.prototype.text
          File.prototype.text = function () {
            window.__texts++
            return o.call(this)
          }
        })
        const good = JSON.parse(exported)
        const bad = [
          ['a mapping of another model', { ...good, modelId: 'someone_else' }, 'This mapping is for another model, or for this one with other joints.'],
          ['a joint the model does not have', { ...good, joints: [{ ...good.joints[0], joint: 'tail_joint' }] }, 'names a joint this model does not have'],
          ['two joints reading one topic joint', { ...good, joints: [good.joints[0], { ...good.joints[1], source: good.joints[0].source }] }, 'uses a topic joint twice'],
          ['markup in the topic', { ...good, topic: '<img src=x onerror=window.__pwn=1>' }, 'angle bracket'],
          ['a saved layout', { version: 1, robotKey: key, name: 'Walk', panels: [], shown: [] }, 'This is not a ROCO joint mapping'],
          ['broken JSON', '{"version": 1,', 'not valid JSON'],
          ['a file over 256 kB', JSON.stringify(good) + ' '.repeat(256 * 1024 + 1), 'larger than 256 kB'],
        ]
        for (const [what, body, why] of bad) {
          const reads = await page.evaluate(() => window.__texts)
          await p.importFile('bad.json', typeof body === 'string' ? body : JSON.stringify(body))
          const said = await p.sees(why, 4000)
          check(said, `mapping: ${what} is refused with the reason (${await p.say()})`)
          check((await p.stored()) === savedText && !(await p.say()).includes('<'), `mapping: ${what} leaves the stored text byte-identical, and the message repeats no markup`)
          if (what.includes('256')) check((await page.evaluate(() => window.__texts)) === reads, 'mapping: a file over 256 kB is refused by its size, without being read')
        }
        await rig.send({ left_knee_joint: 0.2 })
        check((await page.evaluate(() => window.__pwn)) === undefined && (await p.says(FROM)), `mapping: after the refusals the topic still moves the model (${await p.badge()})`)
      }

      // g. a silent topic is not shown as moving
      {
        await rig.send({ left_knee_joint: 0.1 })
        // the new value must be on the page first, or the text of the silence before it is read
        check((await p.shows('left_knee_joint', '0.400 rad')) && !(await p.box.innerText()).includes('Nothing has come'), 'mapping: just after a message the topic is not called silent')
        check(await p.sees('Nothing has come from the topic for over 2 s. These are its last values, not the robot now.', 5000), 'mapping: two seconds without a message are said')
        const states = await p.box.locator('tbody tr').evaluateAll((trs) => [...new Set(trs.map((t) => t.lastElementChild.textContent))])
        check(states.join('|') === 'Last value', `mapping: the table then says "Last value" for every joint (${states.join('|')})`)
        check(await p.says(LAST), `mapping: and so does the 3D view, which does not call them the topic's values now (${await p.badge()})`)
        const held = await settled(p.view)
        // the same values once more: the robot stands still, but the topic is alive
        await rig.send({ left_knee_joint: 0.1 })
        const alive = await p.says(FROM)
        // read before the picture: on a slow computer that takes over 2 s, and then the topic is rightly called silent again
        const knee = await p.row('left_knee_joint')
        check(alive && (await picture(p.view)).equals(held), `mapping: a message with the same values makes the view say "From topic" again, and nothing moves (${await p.badge()})`)
        check(knee[4] === 'Receiving', `mapping: the row of a knee that stands still then says "Receiving" (${knee})`)
        await rig.send({ left_knee_joint: 0.2 })
        check((await p.shows('left_knee_joint', '0.300 rad')) && !(await p.box.innerText()).includes('Nothing has come') && (await p.row('left_knee_joint'))[4] === 'Receiving', 'mapping: a new message takes that back')
      }

      // the G1's own data (frames of the sample, on the page's own socket) does not mix with the topic's pose
      {
        const before = await settled(p.view)
        await g1Data(rig, 40)
        const during = await settled(p.view)
        await rig.send({ left_knee_joint: 0.2 })
        check(during.equals(before) && (await p.says(FROM)), "mapping: the G1's own data does not move the model while the topic does")
      }

      // h. stop, then a reload: the saved mapping is found again and used when its topic is chosen
      await p.btn('Stop').click()
      check(/^Stopped\. The topic does not move the 3D model any more\./.test(await p.say()) && (await p.box.locator('canvas').count()) === 0, `mapping: Stop says so and closes the 3D view (${await p.say()})`)
      check((await p.stored()) === savedText, 'mapping: Stop keeps the saved mapping')
      await page.reload()
      await page.locator('button[data-action=topics]').click({ timeout: PAGE_READY_MS })
      await page.waitForSelector('table tbody tr', { timeout: 10000 })
      check(await p.sees(`A mapping for ${JOINT_TOPIC} is saved for this model. Choose that topic to use it.`), 'mapping: after a reload the page says a mapping is saved')
      check((await rig.topic.inputValue()) === '' && subs().length === 0, `mapping: and still chooses no topic by itself (${subs()})`)
      await rig.pick(JOINT_TOPIC, 1)
      check((await p.sees('Using the mapping saved for this model.')) && (await p.loaded()) && (await p.says(`Waiting for topic ${JOINT_TOPIC}`)), `mapping: choosing its topic uses the saved mapping, and the view says it waits for the first message (${await p.badge()})`)
      await rig.send({ left_knee_joint: 0.2 })
      check(await p.says(FROM), `mapping: with the first message the view says the topic moves it (${await p.badge()})`)
      check(await p.shows('left_knee_joint', '0.300 rad'), `mapping: with the sign and offset that were saved (${await p.row('left_knee_joint')})`)

      // i. a mapping is for its topic: another topic starts from the suggestion and is not in use
      {
        await rig.pick('/arm/joint_states', 2)
        await rig.send({}, '/arm/joint_states', model.slice(15))
        const n = model.length - 15
        check(await p.sees(`${29 - n} joints have no data from the topic and do not move: ${model.slice(0, 4).join(', ')}, ….`), `mapping: a topic with ${n} of the joints says how many do not move, and names them`)
        check(await p.sees(`Joints: ${n} of 29 linked`, 1000), `mapping: the heading of the joint table then counts ${n} of 29 linked`)
        check((await p.row(first))[4] === 'No data: no topic joint is matched to it' && (await p.row(model[20]))[4] === 'Receiving', `mapping: the table gives the reason for a joint without data (${await p.row(first)})`)
        check((await p.btn('Use this mapping').count()) === 1 && (await p.box.locator('canvas').count()) === 0, 'mapping: the mapping saved for the first topic is not used for the second')
      }

      // j. forget: the store is empty again, and focus is not lost
      await p.btn('Forget the saved mapping').click()
      check((await p.say()).startsWith('The saved mapping is deleted.') && Object.keys(JSON.parse(await p.stored())).length === 0, `mapping: Forget deletes it (${await p.stored()})`)
      check(await rig.topic.evaluate((el) => el === document.activeElement), 'mapping: after Forget, focus is on the topic list, not lost')

      // k. a TF topic shows which link each frame means, and says it moves nothing
      await rig.pick(TF_TOPIC, 3)
      await rig.sendFrames(['robot/pelvis', 'left_knee_link', 'camera_tilt'])
      check(await p.sees('Frames: 2 of 3 match a link'), 'mapping: two of three frames are matched to links')
      const frames = await p.box.locator('tbody tr').evaluateAll((trs) => trs.map((t) => [...t.children].map((c) => c.textContent).join('=')))
      check(frames.join('|') === 'robot/pelvis=pelvis|left_knee_link=left_knee_link|camera_tilt=—', `mapping: each frame has its link, and an unknown frame has none (${frames.join('|')})`)
      check((await p.sees('it does not move the model from TF yet', 1000)) && (await p.btn('Use this mapping').count()) === 0, 'mapping: TF is said not to move the model, and cannot be used')

      // l. a mapping whose topic is not there now is kept, and the page says what to do
      await rig.pick('')
      fake.unadvertise([1])
      await sleep(400)
      const sentBefore = fake.allFrames().length
      await p.importFile('m.json', exported)
      check(await p.sees('Imported the mapping. Its topic is not listed now; choose it when it is.'), `mapping: a mapping for a topic that is not listed says so (${await p.say()})`)
      const sent = fake.allFrames().slice(sentBefore).map((f) => f.type)
      check((await p.stored()) === savedText && sent.length === 0, `mapping: it is stored, and nothing is sent for it (${sent})`)

      check(fake.badFrames().length === 0, `mapping: the page sent only the five message types it may (${fake.badFrames().length} others)`)
      check(page.errors.length === 0, `mapping: no page errors (${page.errors[0] ?? ''})`)
    } finally {
      await page.close()
    }
  }

  // m. posing by hand wins over the topic, and the topic comes back after it (a bridge that plays a recording, so posing is offered)
  const byHand = async () => {
    const r = await openMapping(browser, url, 1440, 900, 'dark', { source: 'replay' })
    const q = partsOf(r.page)
    try {
      await q.btn('Use this mapping').click()
      check(await q.loaded(), 'mapping, by hand: the 3D view loads')
      await r.send({ left_knee_joint: 1.2 })
      await q.shows('left_knee_joint', '1.200 rad')
      const data = await settled(q.view)
      await q.box.getByRole('button', { name: 'Pose joints' }).click()
      const slider = r.page.locator('#pose-left_knee_joint')
      const opened = await slider.waitFor({ timeout: 5000 }).then(() => true, () => false)
      check(opened && Math.abs(Number(await slider.inputValue()) - (1.2 * 180) / Math.PI) < 0.1, `mapping, by hand: posing starts from the topic's angle (${opened ? await slider.inputValue() : 'no slider'}°)`)
      check((await q.badge()) === 'Posed by hand — not live data', `mapping, by hand: the badge says so while both are active (${await q.badge()})`)
      await slider.focus()
      await slider.press('Home')
      const hand = await settled(q.view)
      await r.send({ left_knee_joint: 0.4 })
      check((await q.shows('left_knee_joint', '0.400 rad')) && (await settled(q.view)).equals(hand), 'mapping, by hand: a new message of the topic does not move the posed model')
      await r.send({ left_knee_joint: 1.2 })
      await q.box.getByRole('button', { name: 'Stop posing' }).click()
      const after = await settled(q.view)
      await r.send({ left_knee_joint: 1.2 })
      check(await q.says(FROM), `mapping, by hand: after Stop posing the topic moves the model again (${await q.badge()})`)
      check(after.equals(data), "mapping, by hand: and the topic's picture is back, exactly")
      check(r.fake.badFrames().length === 0 && r.page.errors.length === 0, `mapping, by hand: nothing else sent, no page errors (${r.page.errors[0] ?? ''})`)
    } finally {
      await r.page.close()
    }
  }

  // n. leaving the workbench takes the topic's pose away: the G1 view shows the G1's data again, not the topic's joints
  const leaving = async () => {
    const r = await openMapping(browser, url, 1440, 900, 'dark')
    const q = partsOf(r.page)
    const g1 = r.page.locator('section[aria-label$="digital twin"]')
    const g1View = g1.getByRole('img', { name: /^3D view/ })
    const toG1 = async () => {
      await r.page.getByRole('button', { name: 'G1 monitor', exact: true }).click()
      await r.page.waitForSelector('#topics', { state: 'detached', timeout: 10000 })
      await r.page.waitForFunction(() => !!document.querySelector('section[aria-label$="digital twin"] canvas') && !/Loading robot model/.test(document.body.innerText), null, { timeout: PAGE_READY_MS })
      return settled(g1View)
    }
    try {
      const rest = await toG1()
      await r.page.locator('button[data-action=topics]').click()
      await q.box.waitFor({ timeout: 10000 })
      await r.pick(JOINT_TOPIC, 1)
      await r.send({ left_knee_joint: 1.2 })
      await q.btn('Use this mapping').click()
      const loaded = await q.loaded()
      await r.send({ left_knee_joint: 1.2 })
      check(loaded && (await q.says(FROM)), 'mapping, leaving: the topic moves the model in the workbench')
      const back = await toG1()
      const text = await g1.innerText()
      check(!text.includes(JOINT_TOPIC) && !/topic/i.test(text), 'mapping, leaving: the G1 view does not say the topic moves it')
      check(back.equals(rest), "mapping, leaving: the G1 view is the picture from before the workbench, without the topic's knee")
      // the page's own socket now gets the G1's frames (from the sample): the view follows them
      await g1Data(r, 80)
      check(!(await picture(g1View)).equals(rest), "mapping, leaving: the G1's own data moves the view again")
      check(r.page.errors.length === 0, `mapping, leaving: no page errors (${r.page.errors[0] ?? ''})`)
    } finally {
      await r.page.close()
    }
  }

  const importUrdf = async (page, name, urdf) => {
    await page.locator('[data-action="settings"]').first().click()
    await page.getByRole('button', { name: /Import model/ }).click()
    await page.locator('input[type=file][accept*=".urdf"]').setInputFiles({ name: `${name}.urdf`, mimeType: 'text/xml', buffer: Buffer.from(urdf) })
    const dialog = page.locator('[role=dialog]')
    await dialog.getByText(new RegExp(`Imported ${name.replace(/_/g, ' ')}`)).waitFor({ timeout: PAGE_READY_MS })
    await dialog.getByRole('button', { name: 'Done', exact: true }).click()
    await dialog.waitFor({ state: 'detached', timeout: PAGE_READY_MS })
    await sleep(300)
  }

  // o. an imported robot gets a new id at each import: its layouts and its mapping are found again all the same, and not for another robot
  const imported = async () => {
    const r = await openMapping(browser, url, 1440, 900, 'dark', { choose: false })
    const q = partsOf(r.page)
    const menu = r.page.locator('section', { has: r.page.getByRole('heading', { name: /^Layouts for/ }) })
    const listed = async () => (await menu.getByRole('combobox', { name: 'Layout', exact: true }).locator('option').allInnerTexts()).join('|')
    const importRobot = async (name, third = false) => {
      const link = (n) => `<link name="${n}"><visual><geometry><box size="0.1 0.1 0.3"/></geometry></visual></link>`
      const urdf = `<?xml version="1.0"?>\n<robot name="${name}">${link('base')}${link('arm')}${link('slide')}
<joint name="shoulder_joint" type="revolute"><parent link="base"/><child link="arm"/><origin xyz="0 0 0.3"/><axis xyz="0 1 0"/><limit lower="-1.5" upper="1.5" effort="1" velocity="1"/></joint>
<joint name="lift_joint" type="prismatic"><parent link="base"/><child link="slide"/><origin xyz="0.3 0 0"/><axis xyz="0 0 1"/><limit lower="0" upper="0.2" effort="1" velocity="1"/></joint>${third ? `${link('hand')}<joint name="wrist_joint" type="revolute"><parent link="arm"/><child link="hand"/><axis xyz="0 1 0"/><limit lower="-1" upper="1" effort="1" velocity="1"/></joint>` : ''}</robot>`
      await importUrdf(r.page, name, urdf)
    }
    try {
      await importRobot('lift_bot')
      await r.pick(JOINT_TOPIC, 1)
      await r.send({ 'robot/shoulder': 0.3, 'robot/lift': 0.1 }, JOINT_TOPIC, ['robot/lift', 'robot/shoulder'])
      check(await q.sees('All 2 joints are linked to the topic.'), 'mapping, imported: a prefix and a missing _joint are matched')
      check((await q.shows('lift_joint', '0.1000 m')) && (await q.shows('shoulder_joint', '0.300 rad')), 'mapping, imported: the sliding joint is read in metres, the turning one in radians')
      await q.btn('Use this mapping').click()
      await menu.getByLabel('Layout name').fill('Arm')
      await menu.getByRole('button', { name: 'Save as…', exact: true }).click()
      check((await listed()) === 'G1 monitor (built in)|Arm', `mapping, imported: a layout is saved for the imported robot (${await listed()})`)
      const [dl] = await Promise.all([r.page.waitForEvent('download'), menu.getByRole('button', { name: 'Export', exact: true }).click()])
      const layout = readFileSync(await dl.path(), 'utf8')

      await importRobot('lift_bot')
      check((await listed()) === 'G1 monitor (built in)|Arm', `imported again: its layout is still listed (${await listed()})`)
      check((await q.sees('Using the mapping saved for this model.')) && (await q.btn('Stop').count()) === 1, 'imported again: its mapping is in use')
      await menu.locator('input[type=file][accept*=json]').setInputFiles({ name: 'arm.json', mimeType: 'application/json', buffer: Buffer.from(layout) })
      await r.page.waitForFunction(() => /Imported Arm|another robot/.test(document.body.innerText), null, { timeout: 5000 }).catch(() => {})
      check(/Imported Arm/.test(await menu.getByRole('status').innerText()), `imported again: the exported layout is taken (${await menu.getByRole('status').innerText()})`)

      // a file of the same name can be another robot: it is not moved by the first one's mapping, and using its own leaves that one alone
      const firstOnly = await q.stored()
      await importRobot('lift_bot', true)
      check((await q.btn('Stop').count()) === 0 && (await q.btn('Use this mapping').count()) === 1, 'another robot of the same name is not moved by the mapping of the first')
      await q.btn('Use this mapping').click()
      const both = JSON.parse(await q.stored())
      const [firstKey, firstMapping] = Object.entries(JSON.parse(firstOnly))[0]
      check(Object.keys(both).length === 2 && JSON.stringify(both[firstKey]) === JSON.stringify(firstMapping), `and its own mapping does not replace it (${Object.keys(both)})`)

      await importRobot('other_bot')
      check((await listed()) === 'G1 monitor (built in)' && (await q.btn('Stop').count()) === 0, `another imported robot has neither the layout nor the mapping (${await listed()})`)
      await menu.locator('input[type=file][accept*=json]').setInputFiles({ name: 'arm.json', mimeType: 'application/json', buffer: Buffer.from(layout) })
      await r.page.waitForFunction(() => /Imported Arm|another robot/.test(document.body.innerText), null, { timeout: 5000 }).catch(() => {})
      check(/another robot/.test(await menu.getByRole('status').innerText()) && (await listed()) === 'G1 monitor (built in)', 'another imported robot: the layout of the first is refused')
      check(r.page.errors.length === 0, `mapping, imported: no page errors (${r.page.errors[0] ?? ''})`)
    } finally {
      await r.page.close()
    }
  }

  // p. a LowState has no joint names. With the bridge's motor names each joint reads its own motor; without them the page says it is a guess.
  const lowState = async () => {
    const TOPIC = '/lowstate'
    const SCHEMA = `unitree_hg/MotorState[] motor_state\n${SEP}MSG: unitree_hg/MotorState\nfloat32 q\n`
    const joint = (name, child) => `<link name="${child}"/><joint name="${name}" type="revolute"><parent link="base"/><child link="${child}"/><axis xyz="0 1 0"/><limit lower="-1" upper="1" effort="1" velocity="1"/></joint>`
    const urdf = `<?xml version="1.0"?>\n<robot name="knee_bot"><link name="base"/>${joint('right_knee_joint', 'right')}${joint('left_knee_joint', 'left')}</robot>`
    const motors = F.T.G1_29DOF_PROFILE.joints.map((j) => j.id)
    for (const named of [true, false]) {
      const r = await openMapping(browser, url, 1440, 900, 'dark', { choose: false, limits: named ? {} : { jointNames: [] } })
      const q = partsOf(r.page)
      const how = named ? 'LowState, motors named' : 'LowState, motors not named'
      try {
        r.fake.advertise([{ id: 5, topic: TOPIC, type: 'unitree_hg/msg/LowState', schema: SCHEMA, rateHz: 20 }])
        await importUrdf(r.page, 'knee_bot', urdf)
        await r.pick(TOPIC, 5)
        r.fake.publish(TOPIC, F.T.encode(SCHEMA, { motor_state: motors.map((_, i) => ({ q: i / 100 })) }), BASE_NS)
        const place = (id, inFile) => ((named ? motors.indexOf(id) : inFile) / 100).toFixed(3)
        const [right, left] = [place('right_knee_joint', 0), place('left_knee_joint', 1)]
        check((await q.shows('right_knee_joint', `${right} rad`)) && (await q.shows('left_knee_joint', `${left} rad`)), `${how}: the knees read ${right} and ${left} rad (${await q.row('right_knee_joint')} / ${await q.row('left_knee_joint')})`)
        const byName = await q.box.getByText('Joints matched to motors by name').count()
        const guess = await q.box.getByText('Motor order not checked: LowState has no joint names').count()
        check(byName === (named ? 1 : 0) && guess === (named ? 0 : 1), `${how}: the page says how the motors were found (by name ${byName}, not checked ${guess})`)
        check(r.page.errors.length === 0, `${how}: no page errors (${r.page.errors[0] ?? ''})`)
      } finally {
        await r.page.close()
      }
    }
  }

  // q. nothing runs off the side, with the model moving and the table open
  const size = (w, h) => async () => {
    const r = await openMapping(browser, url, w, h, 'dark')
    const q = partsOf(r.page)
    try {
      await q.btn('Use this mapping').click()
      await q.loaded()
      await q.box.locator('summary').click()
      const s = await sideways(r.page)
      check(!s.page && !s.main && !s.first, `mapping, ${w}x${h}: nothing runs off the side (${s.first})`)
      const out = await q.box.evaluate((sec) => {
        const b = sec.getBoundingClientRect()
        const off = [...sec.querySelectorAll('button,select,input:not([type=file]),canvas')].find((e) => e.getClientRects().length > 0 && (e.getBoundingClientRect().right > b.right + 1 || e.getBoundingClientRect().left < b.left - 1))
        return b.left < 0 || b.right > innerWidth + 1 ? 'the section' : off ? `${off.tagName} ${off.textContent?.slice(0, 30)}` : ''
      })
      check(out === '', `mapping, ${w}x${h}: the section and its controls are inside the window (${out})`)
      const v = await q.view.boundingBox()
      check(v !== null && v.width >= 200 && v.height >= 200, `mapping, ${w}x${h}: the 3D view has room (${v ? `${Math.round(v.width)}x${Math.round(v.height)}` : 'none'})`)
      check(r.page.errors.length === 0, `mapping, ${w}x${h}: no page errors (${r.page.errors[0] ?? ''})`)
    } finally {
      await r.page.close()
    }
  }

  // each part has its own page and its own bridge, so two run at a time (more are slower: the pages share one software renderer)
  const queue = [flow, byHand, leaving, imported, lowState, size(320, 700), size(390, 844), size(768, 1024), size(1440, 900)]
  const lane = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await next()
  }
  await Promise.all([lane(), lane()])
  check(F.T.MAPPING_STORAGE_KEY === STORE, 'mapping: (the storage key the checks read is the one the page uses)')
}

/** The playback row of an open recording, read and moved the way a person does. */
export function playerOf(page) {
  const row = page.getByRole('region', { name: 'Playback of the recording' })
  const slider = row.getByRole('slider', { name: 'Recording position, seconds' })
  const until = async (test, timeout = 8000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await sleep(40)) if (await test()) return true
    return false
  }
  const p = {
    row,
    slider,
    speed: row.getByRole('combobox', { name: 'Speed' }),
    until,
    btn: (name) => row.getByRole('button', { name, exact: true }),
    at: async () => Number(await row.getAttribute('data-position')),
    doing: () => row.locator('span[role=status]').innerText(),
    is: (text, timeout) => until(async () => (await p.doing()) === text, timeout),
    /** Drags the thumb to this second and lets go. Returns the position the recording then stands at. */
    drag: async (second) => {
      await row.scrollIntoViewIfNeeded()
      const b = await slider.boundingBox()
      const x = (s) => b.x + 8 + ((b.width - 16) * s) / PLAY.seconds // the thumb is 16 px wide
      const y = b.y + b.height / 2
      await page.mouse.move(x(await p.at()), y)
      await page.mouse.down()
      await page.mouse.move(x(second), y, { steps: 4 })
      await page.mouse.up()
      await until(async () => Math.abs((await p.at()) - second) < 0.3 && !/Seeking/.test(await p.doing()))
      return p.at()
    },
    /** What the plot of `x` holds: its newest and oldest value in the window (seconds of the recording) and how many points. */
    plot: async (topic) => {
      const d = page.locator(`li[data-series="${topic}|x"] [data-held]`)
      if ((await d.count()) === 0) return null
      const { latest, min, points } = await d.evaluate((e) => ({ ...e.dataset }))
      return { latest: Number(latest), min: Number(min), points: Number(points) }
    },
    value: () => page.locator('[data-value=x]').innerText({ timeout: 3000 }).then(Number, () => NaN),
  }
  return p
}
/** Presses "Close the recording" and returns what this element (the first one with these words in it) shows right after, before any timer runs. */
const closeAndRead = (page, selector, words = '') =>
  page.evaluate(async ([sel, has]) => {
    ;[...document.querySelectorAll('#topics button')].find((b) => b.textContent.trim() === 'Close the recording').click()
    await Promise.resolve()
    const el = [...document.querySelectorAll(sel)].find((e) => e.textContent.includes(has))
    return el?.cells ? [...el.cells].map((c) => c.textContent).join(' ') : (el?.textContent ?? 'nothing')
  }, [selector, words])
const chooseMcap = (page, name, buffer) => page.locator('#topics input[type=file][accept=".mcap"]').setInputFiles({ name, mimeType: 'application/octet-stream', buffer })
/** Drops a file on an element of the page, as the browser hands it over. */
const dropOn = (page, selector, name, buffer) =>
  page.evaluate(
    ([sel, n, b64]) => {
      const dt = new DataTransfer()
      dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], n))
      const el = document.querySelector(sel)
      for (const type of ['dragover', 'drop']) el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }))
    },
    [selector, name, Buffer.from(buffer).toString('base64')]
  )

/** Playing a recording: the controls, the panels it feeds, and the bridge's panels when it is closed (check-layout, section 16). */
export async function topicsPlaybackCases({ browser, url, check }) {
  const file = await playable()
  const rig = await openInspecting(browser, url, 1366, 900, 'dark', { more: 20 })
  const { page, fake } = rig
  const p = playerOf(page)
  const heading = () => page.getByRole('heading', { name: /^Inspector/ }).innerText()
  const series = () => page.locator('li[data-series]').evaluateAll((ls) => ls.map((l) => l.dataset.series))
  const windowSel = page.locator('section[aria-labelledby=plot-heading] label', { hasText: /^Window/ }).locator('select')
  const listed = () => page.locator('table tbody tr').count()
  try {
    // the bridge's page before: two fields plotted over 30 s, and a layout that asks for its topic
    await windowSel.selectOption('30')
    await page.getByLabel('Layout name').fill('Bridge')
    await page.getByRole('button', { name: 'Save as…', exact: true }).click()
    await page.getByRole('status').filter({ hasText: 'Saved Bridge' }).waitFor({ timeout: 5000 })
    const before = { series: await series(), heading: await heading(), x: await page.locator('[data-value=x]').innerText() }
    const frames = fake.allFrames().length

    // a. it opens paused at the start, with its own topics and nothing of the bridge
    await chooseMcap(page, 'walk.mcap', file)
    check(await p.is('Paused'), 'playback: a recording opens paused')
    await sleep(400)
    check((await p.at()) === 0, `playback: it stays at the start until Play is pressed (${await p.at()})`)
    check((await listed()) === 3 && (await page.locator('[data-value]').count()) === 0 && (await series()).length === 0, `playback: the list holds the file's topics, and no value or plot of the bridge is left (${await listed()} topics, ${await series()})`)
    check((await page.locator('#topic-entry').count()) === 0, 'playback: a file has no box to ask a bridge for a topic')
    check((await p.speed.locator('option').allInnerTexts()).join() === '0.25×,0.5×,1×,2×,4×,8×', 'playback: the six speeds are offered')

    // b. shown and plotted from the file
    await page.getByRole('button', { name: `Show ${PLAY.fast}`, exact: true }).click()
    await page.locator('[data-value=x]').waitFor({ timeout: 5000 })
    check((await heading()) === `Inspector ${PLAY.fast}`, `playback: the inspector shows the file's topic (${await heading()})`)
    await page.getByRole('button', { name: 'Plot x', exact: true }).click()
    await p.btn('Play').click()
    check(await p.until(async () => (await p.at()) > 1.5), 'playback: Play moves the position')
    const says = await p.doing() // a computer that is busy with other work may truly play slower, and the row then says so
    check(/^Playing at 1×(, slower than asked)?$/.test(says), `playback: the row says it plays (${says})`)
    await p.btn('Pause').click()
    await sleep(300)
    const held = await p.at()
    const shown = await p.plot(PLAY.fast)
    await sleep(700)
    check((await p.at()) === held, `playback: Pause holds the position (${held}, then ${await p.at()})`)
    check(Math.abs(shown.latest - held) < 0.05 && Math.abs((await p.value()) - held) < 0.05, `playback: the plot and the inspector end at the position (${held}: ${shown.latest}, ${await p.value()})`)

    // c. jumping: forward, then back
    const ahead = await p.drag(15)
    await p.until(async () => Math.abs((await p.plot(PLAY.fast)).latest - ahead) < 0.05)
    const far = await p.plot(PLAY.fast)
    check(Math.abs(ahead - 15) < 0.3 && Math.abs(far.latest - ahead) < 0.05 && Math.abs(far.min - (ahead - 10)) < 0.1, `playback: after a jump forward the plot holds the 10 s before the position (${ahead}: ${far.min} to ${far.latest})`)
    const back = await p.drag(6)
    await p.until(async () => Math.abs((await p.plot(PLAY.fast)).latest - back) < 0.05)
    const near = await p.plot(PLAY.fast)
    check(Math.abs(back - 6) < 0.3 && Math.abs(near.latest - back) < 0.05 && near.min < 0.05 && Math.abs((await p.value()) - back) < 0.05, `playback: after a jump back the plot ends at the position, with nothing later (${back}: ${near.min} to ${near.latest}, inspector ${await p.value()})`)
    check((await p.doing()) === 'Paused', 'playback: a jump while paused stays paused')

    // d. a longer window is filled from the file, not only from here on
    await p.drag(18)
    await windowSel.selectOption('5')
    await p.until(async () => (await p.plot(PLAY.fast)).min > 12)
    const short = await p.plot(PLAY.fast)
    await windowSel.selectOption('30')
    await p.until(async () => (await p.plot(PLAY.fast)).min < 0.1)
    const long = await p.plot(PLAY.fast)
    check(short.min > 12 && long.min < 0.1, `playback: a longer window reads the earlier part of the file (from ${short.min}, then from ${long.min})`)

    // d2. a screen reader or voice control sets the slider with no key and no pointer; a drag the browser takes over (scrolling by touch) moves nothing
    const setTo = (second, events) =>
      p.slider.evaluate((el, [v, names]) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v))
        for (const n of names) el.dispatchEvent(n === 'pointercancel' ? new PointerEvent(n, { bubbles: true }) : new Event(n, { bubbles: true }))
      }, [second, events])
    await setTo(6, ['input', 'change'])
    check(await p.until(async () => Math.abs((await p.at()) - 6) < 0.001 && !/Seeking/.test(await p.doing()), 3000), `playback: the slider set without a key or a pointer moves the recording (${await p.at()})`)
    await setTo(9, ['input', 'pointercancel', 'change'])
    await sleep(300)
    const shownAt = Number(await p.slider.inputValue())
    check(Math.abs((await p.at()) - 6) < 0.001 && Math.abs(shownAt - 6) < 0.001, `playback: a cancelled drag leaves the recording and the slider where they were (${await p.at()}, slider ${shownAt})`)

    // e. 8 times as fast, to the end, and again
    await p.drag(2)
    await p.speed.selectOption('8')
    const from = await p.at()
    const t0 = Date.now()
    await p.btn('Play').click()
    await p.until(async () => (await p.at()) > 10)
    const rate = ((await p.at()) - from) / ((Date.now() - t0) / 1000)
    check(rate > 4 && rate < 9, `playback: 8× is about 8 s of the recording per second (${rate.toFixed(1)})`)
    check(await p.is('Ended'), 'playback: it ends at the end')
    check(Math.abs((await p.at()) - PLAY.seconds) < 0.001, `playback: the position is the end (${await p.at()})`)
    await p.speed.selectOption('1')
    await p.btn('Play again').click()
    check(await p.until(async () => (await p.at()) < 3 && /^Playing/.test(await p.doing())), `playback: Play again starts from the beginning (${await p.at()})`)
    await p.btn('Pause').click()

    // f. a layout made for the bridge says which of its topics the file does not have
    const pick = page.locator('label', { hasText: /^Layout(?! name)/ }).locator('select')
    await pick.selectOption('Bridge')
    await page.getByRole('button', { name: 'Apply', exact: true }).click()
    check(await page.getByText(`Not in this recording: ${STATE_TOPIC}.`).first().waitFor({ timeout: 5000 }).then(() => true, () => false), 'playback: a layout names the topic that the recording does not have')

    // g. closed: the bridge's page is as it was, and the bridge was asked for nothing
    const first = await closeAndRead(page, '[data-value=x]')
    check(first === before.x, `playback: the first frame after closing shows the bridge's value, never the recording's (${first}, wanted ${before.x})`)
    await page.locator('[data-value=x]').waitFor({ timeout: 5000 })
    const after = { series: await series(), heading: await heading(), x: await page.locator('[data-value=x]').innerText() }
    check(JSON.stringify(after) === JSON.stringify(before), `playback: closing brings back the bridge's panels as they were (${JSON.stringify(before)}, then ${JSON.stringify(after)})`)
    check((await windowSel.inputValue()) === '30' && (await p.row.count()) === 0, 'playback: the plot\'s window is the bridge\'s again, and the controls are gone')
    const sent = fake.allFrames().slice(frames).filter((f) => f.type)
    check(sent.length === 0, `playback: a recording sends nothing to the bridge (${sent.map((f) => f.type)})`)
    await rig.publish(5)
    check(await p.until(async () => (await p.value()) === rig.count - 1), `playback: the bridge's values go on after it (${await p.value()})`)
    check(page.errors.length === 0, `playback: no page errors (${page.errors[0] ?? ''})`)
  } finally {
    await page.close()
  }
}

/** A recording without an index (read while it plays), and files dropped on the page (check-layout, section 17). */
export async function topicsPlaybackReadingCases({ browser, url, check }) {
  const page = await openStart(browser, url, 1366, 900)
  const p = playerOf(page)
  try {
    // the first 13 blocks of 1 MB take 700 ms each, as from a slow disk, so the reading lasts long enough to look at
    await page.route(/\/assets\/topicWorker-[^/]*\.js$/, async (route) => {
      const r = await route.fetch()
      const slow = 'let __n = 0; const __read = Blob.prototype.arrayBuffer; Blob.prototype.arrayBuffer = async function () { if (this.size === 1048576 && __n++ < 13) await new Promise((r) => setTimeout(r, 700)); return __read.call(this) };\n'
      await route.fulfill({ response: r, body: slow + (await r.text()) })
    })
    await page.locator('input[type=file][accept=".mcap"]').setInputFiles({ name: 'no-index.mcap', mimeType: 'application/octet-stream', buffer: await playable({ summary: false, padMb: 12 }) })
    await p.row.waitFor({ timeout: 15000 })
    check(await p.slider.isDisabled(), 'reading: the slider is off while the file is read')
    check(/Reading the file, \d+ %\. Jumping is available when that is done\./.test(await p.row.innerText()), 'reading: the row says why')
    // the row can be there one update (33 ms) before the sentence
    check(await p.until(async () => /no-index\.mcap: reading the file; \d+ topics so far\./.test(await page.locator('#topics').innerText())), 'reading: the status line says so too')
    await page.getByRole('button', { name: `Show ${PLAY.fast}`, exact: true }).click()
    await p.btn('Play').click()
    await page.locator('[data-value=x]').waitFor({ timeout: 8000 })
    await page.getByRole('button', { name: 'Plot x', exact: true }).click()
    const early = await p.until(async () => ((await p.plot(PLAY.fast))?.points ?? 0) > 20)
    const [pos, off, got] = [await p.at(), await p.slider.isDisabled(), await p.plot(PLAY.fast)]
    check(early && off && pos > 0.2, `reading: it plays while the file is still read (at ${pos} s, slider off ${off})`)
    check(got.min < 0.1, `reading: a field plotted meanwhile shows what came before it too (from ${got.min})`)
    check(await p.until(async () => !(await p.slider.isDisabled()), 20000), 'reading: the slider comes on when the reading is done')
    check(/no-index\.mcap: 4 topics, 5\d\d\d messages over 20\.0 s/.test(await page.locator('#topics').innerText()), 'reading: the status line then has the totals')
    const to = await p.drag(16)
    await p.until(async () => Math.abs((await p.plot(PLAY.fast)).latest - (await p.at())) < 0.1)
    check(to > 15.5, `reading: jumping works then (${to})`)

    // files dropped on the page: a recording is opened here, a robot model goes to the import dialog
    await dropOn(page, '#topics', 'dropped.mcap', await playable())
    const opened = await page.getByText(/^dropped\.mcap: 3 topics/).waitFor({ timeout: 8000 }).then(() => true, () => false)
    check(opened && (await page.locator('[role=dialog]').count()) === 0, 'drop: a dropped recording is opened, with no import dialog')
    check((await p.at()) === 0 && (await p.doing()) === 'Paused', 'drop: it too opens paused')
    await dropOn(page, '#topics', 'report_bot.xacro', Buffer.from(REPORT_XACRO))
    check(await page.getByRole('heading', { name: 'Import report' }).waitFor({ timeout: PAGE_READY_MS }).then(() => true, () => false), 'drop: a dropped robot model still goes to the import dialog')

    // a drop that is read slowly, and the workbench is left meanwhile: nothing may be opened for a page that is gone
    const readers = () => page.workers().filter((w) => /topicWorker/.test(w.url())).length
    await page.reload()
    const switchView = () => page.locator('button[data-action=topics]').click({ timeout: PAGE_READY_MS })
    await switchView()
    await page.waitForSelector('#topics', { timeout: PAGE_READY_MS })
    const slowDrop = async (leave) => {
      const bytes = (await playable()).toString('base64')
      await page.evaluate((b64) => {
        const file = new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'late.mcap')
        const entry = { isFile: true, isDirectory: false, name: file.name, fullPath: `/${file.name}`, file: (ok) => setTimeout(() => ((window.__late = true), ok(file)), 1500) }
        const ev = new Event('drop', { bubbles: true, cancelable: true })
        Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], files: [file], items: [{ kind: 'file', webkitGetAsEntry: () => entry, getAsFile: () => file }] } })
        window.__late = false
        document.querySelector('#topics').dispatchEvent(ev)
      }, bytes)
      if (leave) await leave()
      await page.waitForFunction(() => window.__late, undefined, { timeout: 8000 })
      await sleep(700)
      return readers()
    }
    const stayed = await slowDrop()
    check(stayed > 0 && (await p.row.count()) === 1, `drop: a file that is read slowly is opened when it is there (${stayed} workers)`)
    const left = await slowDrop(async () => {
      await switchView()
      await page.locator('#topics').waitFor({ state: 'detached', timeout: 5000 })
    })
    check(left === 0, `drop: when the workbench is left before the file is there, nothing is opened (${left} workers)`)
    check(page.errors.length === 0, `reading and drop: no page errors (${page.errors[0] ?? ''})`)
  } finally {
    await page.close()
  }
}

/** A topic of a recording that moves the 3D model: the pose belongs to the position, and ends with the recording (check-layout, section 18). */
export async function topicsPlaybackPoseCases({ browser, url, check }) {
  const file = await playable()
  const FROM = `From topic ${JOINT_TOPIC}`
  const LAST = `Last values from topic ${JOINT_TOPIC}`
  const rig = await openMapping(browser, url, 1440, 900, 'dark')
  const { page } = rig
  const m = partsOf(page)
  const p = playerOf(page)
  const knee = async () => (await m.row('left_knee_joint')).join(' ')
  /** The angle the table must show at this position: the newest message at or before it (one every 20 ms, none in the gap). */
  const angleAt = (s) => {
    const t = s > PLAY.gapFrom && s < PLAY.gapTo ? PLAY.gapFrom : Math.floor(s * 50 + 1e-6) / 50
    return t * PLAY.bend
  }
  const standsAt = (s) => p.until(async () => Math.abs(Number.parseFloat(((await knee()).match(/(-?\d+\.\d+)\s*rad/) ?? [])[1]) - angleAt(s)) < 0.0051)
  try {
    await m.btn('Use this mapping').click()
    check(await m.loaded(), 'pose from a recording: the 3D view loads')
    await rig.send()
    const bridge = await settled(m.view)

    // a. the mapping saved for the bridge's topic is used for the same topic of a file
    await chooseMcap(page, 'walk.mcap', file)
    await p.is('Paused')
    check((await rig.topic.inputValue()) === '', 'pose from a recording: no topic is chosen by itself')
    await rig.topic.selectOption(JOINT_TOPIC)
    check(await m.sees('All 29 joints are linked to the topic.'), 'pose from a recording: the 29 joints are matched')
    check(await m.says(FROM), `pose from a recording: the mapping saved for the bridge's topic is in use (${await m.badge()})`)

    // b. paused is not silent: only the file's own time counts
    await m.loaded()
    await sleep(3000)
    check(await m.says(FROM), `pose from a recording: a paused recording is not silent after 3 s (${await m.badge()})`)

    // c. the model stands at the pose of the position, whatever came before
    const at8 = await p.drag(8)
    check(await standsAt(at8), `pose from a recording: at ${at8} s the knee is at ${angleAt(at8).toFixed(3)} rad (${await knee()})`)
    const pose8 = await settled(m.view)
    const at2 = await p.drag(2)
    check(await standsAt(at2), `pose from a recording: back at ${at2} s it is at ${angleAt(at2).toFixed(3)} rad (${await knee()})`)
    const pose2 = await settled(m.view)
    const again = await p.drag(8)
    await standsAt(again)
    const same = await settled(m.view)
    check(!pose2.equals(pose8) && again === at8 && same.equals(pose8), `pose from a recording: the 3D model differs at 2 s and stands the same each time at ${at8} s`)

    // d. 3 s without a message in the file: the last values, said so
    const inGap = await p.drag(12.6)
    check((await m.says(LAST)) && /Last value/.test(await knee()), `pose from a recording: in the gap, at ${inGap} s, the view says these are the last values (${await m.badge()})`)
    await p.drag(14)
    check(await m.says(FROM), `pose from a recording: after the gap the topic moves it again (${await m.badge()})`)

    // e. closed: the pose of the recording is gone, and the bridge's is back
    const first = await closeAndRead(page, '#topics tbody tr', 'left_knee_joint')
    check(/\b0\.0+\s*rad/.test(first), `pose from a recording: the first frame after closing shows no angle of the recording (${first})`)
    check(await p.until(async () => /\b0\.0+\s*rad/.test(await knee())), `pose from a recording: closing brings back the bridge's values (${await knee()})`)
    await rig.send()
    check(await m.says(FROM), 'pose from a recording: the bridge\'s topic moves the model again')
    check((await settled(m.view)).equals(bridge), 'pose from a recording: the 3D model stands as before the recording')
    check(page.errors.length === 0, `pose from a recording: no page errors (${page.errors[0] ?? ''})`)
  } finally {
    await page.close()
  }
}

/** The joints of the workbench's sample that move, and those held at a fixed angle (radians). The other 18 of the 29 stay at 0. */
const SAMPLE_MOVES = ['left_hip_pitch', 'left_knee', 'left_ankle_pitch', 'right_hip_pitch', 'right_knee', 'right_ankle_pitch', 'waist_yaw', 'right_shoulder_roll', 'right_elbow']
const SAMPLE_HELD = { left_shoulder_roll: 0.2, left_elbow: 0.6 }

/** "Try a sample recording": fetched on the press only, all 29 joints linked, 9 of them move; and what the page says when it cannot be had. */
async function sampleCases({ browser, url, check }) {
  const FILE = '**/demo/workbench-sample.mcap'
  const NAME = 'Try a sample recording'
  const page = await openStart(browser, url, 1366, 900)
  try {
    const m = partsOf(page)
    const p = playerOf(page)
    const button = page.getByRole('button', { name: NAME, exact: true })
    const says = (text) => page.locator('#topics [role=status]').filter({ hasText: text }).first().waitFor({ timeout: 8000 }).then(() => true, () => false)
    let asked = 0
    page.on('request', (r) => { if (r.url().endsWith('/demo/workbench-sample.mcap')) asked++ })
    await page.getByRole('button', { name: 'Topic workbench', exact: true }).click()
    await button.waitFor({ timeout: PAGE_READY_MS })
    const words = await page.locator('#topics').innerText()
    check(/computed, not from a robot/.test(words) && /All 29 joints can be linked/.test(words) && /9 of them move, 2 are held at a fixed angle and 18 stay at 0/.test(words), 'sample recording: the page says that it is computed, and that 9 of the 29 joints move')
    check(asked === 0, `sample recording: nothing is fetched before the press (${asked})`)

    // a. it cannot be had: the page says so and opens nothing, whether the server answers 404 or not at all
    for (const [how, answer] of [['404', (r) => r.fulfill({ status: 404, body: 'no' })], ['no answer', (r) => r.abort()]]) {
      await page.route(FILE, answer)
      await button.click()
      check(await says('The sample recording could not be loaded.'), `sample recording, ${how}: the page says that it could not be loaded`)
      check((await p.row.count()) === 0 && (await button.count()) === 1, `sample recording, ${how}: no recording is opened, and the button is still there`)
      await page.unroute(FILE)
    }

    // b. it comes late, after the person opened a file of their own: that file stays
    let free
    const gate = new Promise((r) => (free = r))
    await page.route(FILE, async (r) => { await gate; await r.continue() })
    await button.click()
    check(await says('Loading the sample recording'), 'sample recording: the page says that it is loading')
    await chooseMcap(page, 'mine.mcap', await playable())
    await p.is('Paused')
    const came = page.waitForResponse(FILE, { timeout: 8000 })
    free()
    await (await came).finished()
    await sleep(500)
    check(await says('mine.mcap: '), 'sample recording: one that arrives late does not replace the file opened meanwhile')
    await page.unroute(FILE)
    await page.getByRole('button', { name: 'Close the recording' }).click()

    // c. it opens, and all 29 joints are linked
    await button.click()
    check((await p.is('Paused')) && (await says('workbench-sample.mcap: 2 topics, 1002 messages over 20.0 s')), 'sample recording: the button opens it, paused')
    check((await button.count()) === 0, 'sample recording: the button is gone while a recording is open')
    await page.getByRole('combobox', { name: 'Joint topic' }).selectOption(JOINT_TOPIC)
    check(await m.sees('All 29 joints are linked to the topic.'), 'sample recording: all 29 joints are linked')
    await m.btn('Use this mapping').click()
    check((await m.loaded()) && (await m.says(`From topic ${JOINT_TOPIC}`)), 'sample recording: it moves the 3D model')

    // d. 9 of them move, 2 are held and 18 stay at 0: every joint's angle at five places of the file
    const angles = () => m.box.locator('tbody tr').evaluateAll((rows) => rows.map((r) => [r.querySelector('th').textContent.replace(/_joint$/, ''), Number.parseFloat(r.cells[4].textContent)]))
    const seen = new Map()
    const pictures = []
    for (const s of [0, 2.5, 6.6, 12.3, 17]) {
      const at = s ? await p.drag(s) : 0
      const bend = 0.3 * (1 - Math.cos((2 * Math.PI * at) / 5)) // the knee's curve in make_sample_mcap.mjs; the file has a message every 40 ms
      const there = await p.until(async () => Math.abs(new Map(await angles()).get('left_knee') - bend) < 0.02)
      check(there, `sample recording: at ${at} s the knee stands at ${bend.toFixed(2)} rad`)
      if (s < 3) pictures.push(await settled(m.view))
      for (const [joint, a] of await angles()) seen.set(joint, [...(seen.get(joint) ?? []), a])
    }
    const spans = [...seen].map(([joint, a]) => ({ joint, a, span: Math.max(...a) - Math.min(...a) }))
    const moving = spans.filter((j) => !(j.span <= 0.001)).map((j) => j.joint) // NaN (no angle shown) counts as wrong here, not as still
    check(seen.size === 29 && spans.every((j) => j.a.length === 5 && j.a.every(Number.isFinite)), `sample recording: the table shows an angle for each of the 29 joints (${seen.size})`)
    check([...moving].sort().join() === [...SAMPLE_MOVES].sort().join() && spans.every((j) => !SAMPLE_MOVES.includes(j.joint) || j.span > 0.1), `sample recording: exactly the 9 moving joints move, each by more than 0.1 rad (${moving.join(', ')})`)
    const wrong = spans.filter((j) => !SAMPLE_MOVES.includes(j.joint) && !j.a.every((a) => Math.abs(a - (SAMPLE_HELD[j.joint] ?? 0)) < 0.001))
    check(wrong.length === 0, `sample recording: 2 joints are held at their angle and 18 stay at 0 (${wrong.map((j) => `${j.joint} ${j.a}`).join('; ')})`)
    check(!pictures[0].equals(pictures[1]), 'sample recording: the 3D model stands differently at 0 s and 2.5 s')
    check(page.errors.length === 0, `sample recording: no page errors (${page.errors[0] ?? ''})`)
  } finally {
    await page.close()
  }
}

/** The pose of a recording ends with it: with no bridge at all, and beside the G1 view (check-layout, section 18.2). */
export async function topicsPlaybackPoseEndCases({ browser, url, check }) {
  const file = await playable()
  const FROM = `From topic ${JOINT_TOPIC}`

  // f. with no bridge at all, closing the recording leaves no pose behind
  const alone = await openRecording(browser, url, 1366, 900, file)
  try {
    const q = partsOf(alone)
    await alone.getByRole('combobox', { name: 'Joint topic' }).selectOption(JOINT_TOPIC)
    await q.btn('Use this mapping').click()
    check((await q.loaded()) && (await q.says(FROM)), 'pose from a recording: it works without a bridge')
    await alone.getByRole('button', { name: 'Close the recording' }).click()
    await alone.waitForTimeout(300)
    check((await q.box.count()) === 0 && (await alone.locator('#topics canvas').count()) === 0, 'pose from a recording: with no bridge, closing removes the 3D view')
    check(alone.errors.length === 0, `pose from a recording, no bridge: no page errors (${alone.errors[0] ?? ''})`)
  } finally {
    await alone.close()
  }

  await sampleCases({ browser, url, check })

  // g. the G1 view beside it (here with the sample) never keeps the pose: not after the recording is closed, and not when the page is left with it open
  const demo = await newPage(browser, 1440, 900)
  try {
    const q = partsOf(demo)
    const g1 = demo.locator('section[aria-label$="digital twin"]')
    await demo.goto(url)
    for (const [how, closes] of [['closed', true], ['left open', false]]) {
      await demo.locator('button[data-action=topics]').click({ timeout: PAGE_READY_MS })
      await chooseMcap(demo, 'walk.mcap', file)
      await playerOf(demo).is('Paused')
      await demo.getByRole('combobox', { name: 'Joint topic' }).selectOption(JOINT_TOPIC)
      if (closes) await q.btn('Use this mapping').click()
      check((await q.loaded()) && (await q.says(FROM)), `pose from a recording, ${how}: it moves the model in the workbench`)
      if (closes) await demo.getByRole('button', { name: 'Close the recording' }).click()
      await demo.getByRole('button', { name: 'G1 monitor', exact: true }).click()
      await g1.locator('canvas').waitFor({ timeout: PAGE_READY_MS })
      await g1.getByText('Loading robot model…').waitFor({ state: 'detached', timeout: PAGE_READY_MS })
      const text = await g1.innerText()
      check(!/topic/i.test(text), `pose from a recording, ${how}: the G1 view does not show it (${text.match(/.*topic.*/i)?.[0] ?? ''})`)
    }
    check(demo.errors.length === 0, `pose from a recording, beside the G1 view: no page errors (${demo.errors[0] ?? ''})`)
  } finally {
    await demo.close()
  }
}

/** The playback row at four widths and with large text: nothing runs off the side, and every control is inside the row (check-layout, section 19). */
export async function topicsPlaybackSizeCases({ browser, url, check }) {
  const file = await playable()
  const cases = [[320, 700, 100], [768, 900, 100], [1366, 768, 100], [1600, 900, 100], [320, 700, 130], [1366, 768, 130]]
  await Promise.all(cases.map(async ([w, h, textScale]) => {
    const at = `playback row, ${w}x${h}, text ${textScale} %`
    const page = await openStart(browser, url, w, h)
    try {
      if (textScale !== 100) {
        await page.addInitScript((n) => localStorage.setItem('roco.ui.v1', JSON.stringify({ ...JSON.parse(localStorage.getItem('roco.ui.v1') ?? '{}'), textScale: n })), textScale)
        await page.reload()
      }
      await page.locator('input[type=file][accept=".mcap"]').setInputFiles({ name: 'check.mcap', mimeType: 'application/octet-stream', buffer: file })
      const p = playerOf(page)
      await p.row.waitFor({ timeout: PAGE_READY_MS })
      await page.getByRole('button', { name: `Show ${PLAY.fast}`, exact: true }).click()
      await page.getByRole('button', { name: 'Plot x', exact: true }).click()
      await p.speed.selectOption('0.25') // the longest words of the row: "Playing at 0.25×"
      await p.drag(12)
      await p.btn('Play').click()
      await sleep(400)
      const s = await sideways(page, '#topics')
      check(!s.page && !s.main && !s.first, `${at}: nothing runs off the side (${s.first})`)
      const out = await p.row.evaluate((row) => {
        const r = row.getBoundingClientRect()
        const parts = [...row.querySelectorAll('button, select, input, span')].filter((e) => {
          const b = e.getBoundingClientRect()
          return b.left < r.left - 0.5 || b.right > r.right + 0.5 || b.top < r.top - 0.5 || b.bottom > r.bottom + 0.5
        })
        return { inside: r.left >= 0 && r.right <= innerWidth + 0.5, parts: parts.map((e) => e.tagName), slider: row.querySelector('input').getBoundingClientRect().width }
      })
      check(out.inside && out.parts.length === 0, `${at}: every control is inside the row (${JSON.stringify(out)})`)
      check(out.slider >= 96, `${at}: the slider is at least 96 px wide (${out.slider})`)
      if (w >= 768) {
        await page.locator('#topics').evaluate((m) => m.scrollTo(0, 600))
        await sleep(150)
        const top = await page.evaluate(() => [document.querySelector('section[data-position]').getBoundingClientRect().top, document.querySelector('#topics').getBoundingClientRect().top])
        check(top[0] >= top[1] - 1 && top[0] < top[1] + 20, `${at}: the row stays in view while the page scrolls (${top})`)
      }
      check(page.errors.length === 0, `${at}: no page errors (${page.errors[0] ?? ''})`)
    } finally {
      await page.close()
    }
  }))
}

/**
 * check-a11y, section 7: axe on the start screen, the live list, the recording's list, the inspector, the layout menu and the joint mapping in all three themes at 320, 768 and 1600 px;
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
    // a topic moving the 3D model, one joint's link open and the table of all joints open
    mapping: async (w, h, theme) => {
      const rig = await openMapping(browser, url, w, h, theme)
      const box = rig.page.locator('section', { has: rig.page.getByRole('heading', { name: 'Move the 3D model with a topic' }) })
      await box.getByRole('button', { name: 'Use this mapping', exact: true }).click()
      await box.locator('canvas').waitFor({ timeout: PAGE_READY_MS })
      await box.getByText('Loading robot model…').waitFor({ state: 'detached', timeout: PAGE_READY_MS })
      await box.locator('label', { hasText: /^Joint(?! topic)/ }).locator('select').selectOption('left_knee_joint')
      await box.locator('summary').click()
      return rig.page
    },
    // a recording playing slowly, one of its fields plotted
    playing: async (w, h, theme) => {
      const page = await openRecording(browser, url, w, h, await playable(), theme)
      await page.getByRole('button', { name: `Show ${PLAY.fast}`, exact: true }).click()
      await page.getByRole('button', { name: 'Plot x', exact: true }).click()
      const p = playerOf(page)
      await p.speed.selectOption('0.25')
      await p.btn('Play').click()
      await p.until(async () => (await p.at()) > 0.1)
      return page
    },
    // the workbench's file is gone from the server, as after an update of ROCO: the message is the main area
    missing: async (w, h, theme) => {
      const page = await newPage(browser, 1440, 900, theme)
      const fake = await newBridge([], { source: 'robot', iface: 'eth0' })
      await page.routeWebSocket(/^ws:\/\/bridge\.test:8765\//, (ws) => attachRoute(fake, ws))
      await page.route(/\/assets\/TopicsSurface-/, (route) => route.fulfill({ status: 404 }))
      await page.goto(url.replace('?demo=1', '?ws=' + encodeURIComponent(BRIDGE)))
      await page.locator('button[data-action=topics]').click({ timeout: PAGE_READY_MS })
      await page.getByRole('button', { name: 'Reload the page', exact: true }).waitFor({ timeout: 10000 })
      await page.setViewportSize({ width: w, height: h })
      await page.waitForTimeout(300)
      return page
    },
    ros2: (w, h, theme) => openRos2(w, h, theme),
    // the same bridge hangs: the message about it, and a header that says so
    'ros2, silent': async (w, h, theme) => {
      const page = await openRos2(w, h, theme, (fake) => (fake.quiet = true))
      await page.getByText('The ROS 2 bridge has sent nothing for over 3 s, so its topics are not live.', { exact: true }).waitFor({ timeout: 10000 })
      return page
    },
  }
  /** A ROS 2 bridge, whose page is the workbench alone: a topic with a note, one without a schema and one that is not measured. */
  const openRos2 = async (w, h, theme, then) => {
    const page = await newPage(browser, w, h, theme)
    const channel = (id, topic, extra, more) => ({ id, topic, type: 'check/X', schema: F.T.FIXTURE_SCHEMA, rateHz: 20, ...more, extra: { publishers: 1, ...extra } })
    const fake = new FakeV2Bridge({ ros2: { path: 'rclpy' }, channels: [channel(1, '/scan', { publishers: 2 }), channel(2, '/odd', { schemaError: 'No package my_robot_msgs on this computer.' }, { schema: '' }), channel(3, '/other', {})] })
    await page.routeWebSocket(/^ws:\/\/bridge\.test:8765\//, (ws) => attachRoute(fake, ws))
    await page.goto(url.replace('?demo=1', '?ws=' + encodeURIComponent(BRIDGE)))
    await page.getByRole('button', { name: 'Show /scan', exact: true }).click({ timeout: PAGE_READY_MS })
    await page.getByText(/^Its 2 publishers share one rate here/).waitFor({ timeout: 10000 })
    then?.(fake)
    return page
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
          if (kind === 'missing') {
            const mains = await page.locator('main, [role=main]').evaluateAll((els) => els.map((e) => e.id))
            check(mains.join() === 'topics', `${at}: the message is in the page's one main area, #topics (${mains.join() || 'none'})`)
            const skip = page.getByRole('link', { name: 'Skip to the topic workbench' })
            await skip.focus()
            await page.keyboard.press('Enter')
            const on = await page.evaluate(() => `${document.activeElement.tagName.toLowerCase()}#${document.activeElement.id}`)
            check(on === 'main#topics', `${at}: the skip link moves the focus into it (${on})`)
          }
        } finally {
          await page.close()
        }
      }
    }
  }
  check(runs === 90, `axe ran ${runs} times on the start screen, the topic list, the inspector with its plot, the layout menu, the joint mapping, a playing recording, a workbench that could not be loaded, and a ROS 2 bridge that speaks and one that is silent`)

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
      // the message has two controls; both are asked for by name below
      check(stops.length >= (kind === 'missing' ? 2 : 6), `keyboard, ${kind}: Tab reaches the controls (${stops.length} stops)`)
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
      if (kind === 'mapping') {
        for (const name of ['Stop', 'Export mapping', 'Import mapping', 'Forget the saved mapping']) check(stops.some((s) => s.what.includes(name)), `keyboard, mapping: ${name} is reached`)
        check(stops.filter((s) => s.what.startsWith('select')).length >= 4 && stops.some((s) => /Reversed/.test(s.what)) && stops.some((s) => /Offset/.test(s.what)) && stops.some((s) => s.what.startsWith('summary')), 'keyboard, mapping: the topic, the joint, its topic joint, sign, unit, offset and the table are reached')
      }
      if (kind === 'missing') {
        for (const name of ['Reload the page', 'G1 monitor']) check(stops.some((s) => s.what === `button "${name}"`), `keyboard, missing: ${name} is reached (${stops.map((s) => s.what).join(' | ')})`)
      }
      if (kind === 'playing') {
        for (const name of ['Pause', 'Recording position']) check(stops.some((s) => s.what.includes(name)), `keyboard, playing: ${name} is reached`)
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

  // a recording by keyboard alone, with and without reduced motion: it does not start by itself; Play, speed, the slider by arrows (set on
  // release); and while only the clock moves, no live region changes, so a screen reader is not talked over
  for (const reduced of [false, true]) {
    const at = `playing by keyboard${reduced ? ', reduced motion' : ''}`
    const page = await openStart(browser, url, 1366, 768)
    try {
      if (reduced) await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.locator('input[type=file][accept=".mcap"]').setInputFiles({ name: 'check.mcap', mimeType: 'application/octet-stream', buffer: await playable() })
      const p = playerOf(page)
      await p.row.waitFor({ timeout: PAGE_READY_MS })
      await sleep(1000)
      check((await p.at()) === 0 && (await p.doing()) === 'Paused', `${at}: opening does not start it (${await p.at()}, ${await p.doing()})`)
      await p.slider.focus()
      check(/^0\.0 of 20\.0 seconds$/.test(await p.slider.getAttribute('aria-valuetext')), `${at}: the slider says its value in words (${await p.slider.getAttribute('aria-valuetext')})`)
      await page.keyboard.down('PageUp')
      await page.keyboard.down('ArrowRight')
      const during = [await p.at(), await p.slider.getAttribute('aria-valuetext')]
      await page.keyboard.up('ArrowRight')
      await page.keyboard.up('PageUp')
      check(during[0] === 0 && during[1] === '1.1 of 20.0 seconds', `${at}: held keys move the thumb, not yet the recording (${during})`)
      check(await p.until(async () => Math.abs((await p.at()) - 1.1) < 0.001), `${at}: letting go sets the position (${await p.at()})`)
      await p.btn('Play').focus()
      await page.keyboard.press('Enter')
      check(await p.until(async () => /^Playing/.test(await p.doing()) && (await p.at()) > 1.3), `${at}: Enter on Play starts it`)
      const said = await page.evaluate(async () => {
        const n = []
        const mo = new MutationObserver((ms) => n.push(...ms.map((m) => (m.target.nodeType === 3 ? m.target.data : m.target.textContent))))
        for (const el of document.querySelectorAll('#topics [role=status], #topics [aria-live]')) mo.observe(el, { childList: true, characterData: true, subtree: true })
        await new Promise((r) => setTimeout(r, 1500))
        mo.disconnect()
        return n
      })
      check(said.length === 0, `${at}: no live region changes while only the clock moves (${said.slice(0, 3).join(' | ')})`)
      await page.keyboard.press('Space')
      check(await p.is('Paused'), `${at}: Space on the same button pauses it`)
      check((await page.evaluate(() => document.activeElement?.textContent)) === 'Play', `${at}: the focus stays on the button`)
      check(page.errors.length === 0, `${at}: no page errors (${page.errors[0] ?? ''})`)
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
