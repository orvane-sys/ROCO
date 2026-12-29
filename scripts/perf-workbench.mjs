#!/usr/bin/env node
// How the topic workbench performs on this PC: frame times, click-to-result delay, memory, and how many MB/s the page takes. A fake
// protocol-v2 bridge on a real local WebSocket sends JointState 50 Hz, Imu 100 Hz, Odometry 50 Hz and 10 more topics at 20 Hz; the page
// (dist/) plots 20 fields.
//   npm run build && node scripts/perf-workbench.mjs [part ...] [--seconds N] [--gpu | --window] [--ci]
// Parts (default: plots model throttle; with --ci: plots):
//   plots     no 3D view: frame times, work per second, click-to-result, then heap for --seconds (60)
//   model     the 3D model moved by the JointState topic
//   throttle  plots again with the CPU slowed 4 times
//   ceiling   image-sized and point-cloud-sized messages at rising rates: the MB/s taken with nothing lost
//   latency   from the bridge's stamp to the value on the screen, for the inspector, a plot and the 3D view, over 20 s each without and with
//             the 3D view. The bridge and the page run on this PC, so the network is not in it; the time of the screen itself is not either
//   mcap      a generated large recording (--mcap-mb N, default 512; --no-summary leaves out its index), made in the temporary folder and
//             deleted again: first plot, jumps, then --seconds of playing at 1x and at 8x with the heap of the page and its workers.
//             --overlap: the worst case that is still read, chunks of 60 MB, four at a time over the same seconds; --zstd: packed chunks
// --gpu uses this PC's graphics instead of software drawing (the 3D numbers mean something only then). --ci runs the plots part and fails when it is over the BUDGET.
// --window opens a visible Chrome window that draws as Chrome itself chooses: keep it in front and leave the PC alone until it closes.
// The numbers depend on the PC and on what else runs, so the load average is printed with them.
import { createHash, randomFillSync } from 'node:crypto'
import { createWriteStream, mkdtempSync, rmSync, statSync, statfsSync } from 'node:fs'
import { createServer } from 'node:http'
import { cpus, loadavg, tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { PAGE_READY_MS, guardCsp, startBrowser, tally } from './lib-browser.mjs'
import { FakeV2Bridge, encodeBatch } from './lib-fake-v2.mjs'
import { JOINT_SCHEMA, JOINT_TOPIC, fixtures, openStart, playerOf, sleep } from './lib-topics-ui.mjs'

const argv = process.argv.slice(2)
const option = (name, fallback) => {
  const i = argv.indexOf(name)
  return i < 0 ? fallback : Number(argv.splice(i, 2)[1])
}
const flag = (name) => argv.includes(name) && argv.splice(argv.indexOf(name), 1).length > 0
const seconds = option('--seconds', 60)
const mcapMb = option('--mcap-mb', 512)
const gpu = flag('--gpu')
const visible = flag('--window')
const ci = flag('--ci')
const summary = !flag('--no-summary')
const overlap = flag('--overlap')
const zstd = flag('--zstd')
const parts = argv.length ? argv : ci ? ['plots'] : ['plots', 'model', 'throttle']
const unknown = parts.filter((p) => !['plots', 'model', 'throttle', 'ceiling', 'latency', 'mcap'].includes(p))
if (unknown.length || !(seconds >= 20) || !(mcapMb > 0)) {
  console.error(`perf-workbench: ${unknown.length ? `no part called ${unknown.join(', ')}` : '--seconds is at least 20, --mcap-mb above 0'}`)
  process.exit(1)
}

// Limits for --ci: the plots part, drawn in software. Measured 2026-12-22 on 4 cores of a 14-core laptop, twice: p99 16.8 ms, main thread
// 178 ms/s, worker 7.8 ms/s, click p95 82 ms, heap growth 0.4 MB (1.8 MB on all cores). The room is for a slower, shared CI machine.
const BUDGET = { p99: 50, busy: 450, worker: 40, click: 250, growth: 5 }

// Limits for the mcap part: seconds until the first plot, and MB held by the page and its three workers together.
const MCAP = { firstPlot: 10, heap: 500 }

// --- the bridge ---------------------------------------------------------------------------------------------------------------

/**
 * Serves the fake bridge on a real WebSocket. Playwright's own stand-in passes every message through the page's main thread as text,
 * which would be measured as the page's work. The page sends only short text messages, so only those are read.
 */
async function serve(fake) {
  const server = createServer()
  const sockets = new Set()
  server.on('upgrade', (req, socket) => {
    socket.setNoDelay(true)
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    sockets.add(socket)
    const frame = (opcode, body) => {
      const n = body.length
      const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : n < 65536 ? Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]) : Buffer.alloc(10)
      if (n >= 65536) {
        head[0] = 0x80 | opcode
        head[1] = 127
        head.writeBigUInt64BE(BigInt(n), 2)
      }
      socket.write(head)
      socket.write(body)
    }
    const client = fake.attach({ send: (d) => (typeof d === 'string' ? frame(1, Buffer.from(d)) : frame(2, d)) }, req.url)
    client.socket = socket
    let buf = Buffer.alloc(0)
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d])
      for (;;) {
        if (buf.length < 6) return
        let n = buf[1] & 127
        let at = 2
        if (n === 126) {
          n = buf.readUInt16BE(2)
          at = 4
        } else if (n === 127) return socket.destroy() // the page never sends a message this long
        if (buf.length < at + 4 + n) return
        const mask = buf.subarray(at, at + 4)
        const body = Buffer.from(buf.subarray(at + 4, at + 4 + n)).map((b, i) => b ^ mask[i & 3])
        const opcode = buf[0] & 15
        buf = buf.subarray(at + 4 + n)
        if (opcode === 1) fake.receive(client, body.toString())
        else if (opcode === 8) socket.end()
      }
    })
    const gone = () => {
      sockets.delete(socket)
      fake.closed(client)
    }
    socket.on('close', gone)
    socket.on('error', gone)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `ws://127.0.0.1:${server.address().port}/`,
    close() {
      for (const s of sockets) s.destroy()
      server.close()
    },
  }
}

const SEP = '='.repeat(80) + '\n'
const VEC = `${SEP}MSG: geometry_msgs/Vector3\nfloat64 x\nfloat64 y\nfloat64 z\n${SEP}MSG: geometry_msgs/Quaternion\nfloat64 x\nfloat64 y\nfloat64 z\nfloat64 w\n`
const HEADER = `${SEP}MSG: std_msgs/Header\nbuiltin_interfaces/Time stamp\nstring frame_id\n${SEP}MSG: builtin_interfaces/Time\nint32 sec\nuint32 nanosec\n`
const IMU = `std_msgs/Header header\ngeometry_msgs/Quaternion orientation\nfloat64[9] orientation_covariance\ngeometry_msgs/Vector3 angular_velocity\nfloat64[9] angular_velocity_covariance\ngeometry_msgs/Vector3 linear_acceleration\nfloat64[9] linear_acceleration_covariance\n${HEADER}${VEC}`
const ODOM = `std_msgs/Header header\nstring child_frame_id\ngeometry_msgs/PoseWithCovariance pose\ngeometry_msgs/TwistWithCovariance twist\n${HEADER}${VEC}${SEP}MSG: geometry_msgs/PoseWithCovariance\ngeometry_msgs/Pose pose\nfloat64[36] covariance\n${SEP}MSG: geometry_msgs/Pose\ngeometry_msgs/Point position\ngeometry_msgs/Quaternion orientation\n${SEP}MSG: geometry_msgs/Point\nfloat64 x\nfloat64 y\nfloat64 z\n${SEP}MSG: geometry_msgs/TwistWithCovariance\ngeometry_msgs/Twist twist\nfloat64[36] covariance\n${SEP}MSG: geometry_msgs/Twist\ngeometry_msgs/Vector3 linear\ngeometry_msgs/Vector3 angular\n`
const IMAGE = `std_msgs/Header header\nuint32 height\nuint32 width\nstring encoding\nuint8 is_bigendian\nuint32 step\nuint8[] data\n${HEADER}`
const CLOUD = `std_msgs/Header header\nuint32 height\nuint32 width\nsensor_msgs/PointField[] fields\nbool is_bigendian\nuint32 point_step\nuint32 row_step\nuint8[] data\nbool is_dense\n${HEADER}${SEP}MSG: sensor_msgs/PointField\nstring name\nuint32 offset\nuint8 datatype\nuint32 count\n`
const PARTS = ['x', 'y', 'z', 'w']
const FIELDS = [
  ...PARTS.map((k) => ['/imu', `orientation.${k}`]),
  ...PARTS.slice(0, 3).map((k) => ['/imu', `angular_velocity.${k}`]),
  ...PARTS.slice(0, 3).map((k) => ['/imu', `linear_acceleration.${k}`]),
  ...PARTS.slice(0, 3).map((k) => ['/odom', `pose.pose.position.${k}`]),
  ...PARTS.map((k) => ['/odom', `pose.pose.orientation.${k}`]),
  ...PARTS.slice(0, 3).map((k) => ['/odom', `twist.twist.linear.${k}`]),
]

const { T, hello } = await fixtures()
const stamp = (s) => ({ stamp: { sec: Math.floor(s), nanosec: Math.floor((s % 1) * 1e9) }, frame_id: 'base' })
const vec = (s, k) => ({ x: Math.sin(s * k), y: Math.cos(s * k), z: Math.sin(s * k * 0.5) })
const quat = (s) => ({ ...vec(s, 1), w: Math.cos(s / 2) })
const names = T.G1_29DOF_PROFILE.joints.map((j) => j.id)
const cov = (n) => new Float64Array(n).fill(0.01)
const TOPICS = [
  { topic: JOINT_TOPIC, type: 'sensor_msgs/msg/JointState', schema: JOINT_SCHEMA, rateHz: 50, make: (s) => ({ header: stamp(s), name: names, position: names.map((_, i) => 0.2 * Math.sin(s * 3 + i)), velocity: names.map(() => 0.1), effort: names.map(() => 1) }) },
  { topic: '/imu', type: 'sensor_msgs/msg/Imu', schema: IMU, rateHz: 100, make: (s) => ({ header: stamp(s), orientation: quat(s), orientation_covariance: cov(9), angular_velocity: vec(s, 3), angular_velocity_covariance: cov(9), linear_acceleration: vec(s, 5), linear_acceleration_covariance: cov(9) }) },
  { topic: '/odom', type: 'nav_msgs/msg/Odometry', schema: ODOM, rateHz: 50, make: (s) => ({ header: stamp(s), child_frame_id: 'base', pose: { pose: { position: vec(s, 0.3), orientation: quat(s) }, covariance: cov(36) }, twist: { twist: { linear: vec(s, 1), angular: vec(s, 2) }, covariance: cov(36) } }) },
  ...Array.from({ length: 10 }, (_, i) => ({ topic: `/robot/part_${i}/state`, type: 'check/X', schema: T.FIXTURE_SCHEMA, rateHz: 20, make: (s) => ({ x: Math.sin(s + i) }) })),
].map((t, i) => ({ ...t, id: i + 1 }))

/**
 * Sends every topic at its rate to whoever subscribed, one batch per client and tick, as the bridge does. `T.encode` parses the schema each
 * time, so the messages are made before. With `probe` the stamps are this PC's clock, and `probe(n)` makes message `n` of the joint topic.
 */
function play(fake, probe) {
  const LOOP = 200
  const ready = TOPICS.map((t) => Array.from({ length: LOOP }, (_, i) => T.encode(t.schema, t.make(1000 + i / t.rateHz))))
  const start = performance.now()
  const baseNs = probe ? BigInt(Date.now()) * 1000000n : 1000n * 1000000000n
  const sent = TOPICS.map(() => 0)
  const timer = setInterval(() => {
    const now = (performance.now() - start) / 1000
    const due = TOPICS.map((t, k) => {
      const list = []
      while (sent[k] < now * t.rateHz) {
        const payload = probe && t.topic === JOINT_TOPIC ? probe(sent[k]) : ready[k][sent[k] % LOOP]
        list.push({ ns: baseNs + BigInt(Math.round((sent[k] / t.rateHz) * 1e9)), payload })
        sent[k]++
      }
      return list
    })
    for (const c of fake.v2clients()) {
      const records = []
      for (const [sub, s] of c.subs) for (const r of due[s.channel - 1] ?? []) records.push({ sub, ...r })
      if (records.length) c.transport.send(encodeBatch(records.sort((a, b) => (a.ns < b.ns ? -1 : 1))))
    }
  }, 10)
  const stop = () => clearInterval(timer)
  stop.baseMs = Number(baseNs / 1000000n)
  return stop
}

// --- the page -----------------------------------------------------------------------------------------------------------------

/** Runs in the page before anything else: keeps every frame's time, and for a click the time from the input to the painted result. */
function instrument() {
  const P = (window.__perf = { frames: [], clicks: [], longest: 0 })
  let last = 0
  const loop = (t) => {
    if (last) P.frames.push(t - last)
    last = t
    requestAnimationFrame(loop)
  }
  requestAnimationFrame(loop)
  addEventListener('click', (e) => (P.clickAt = e.timeStamp), true)
  /** Resolves with the ms from the next click to the first frame after the page shows `plots` panels, or a Pause button that is `paused`. */
  P.until = ({ plots, paused }) =>
    new Promise((resolve) => {
      const done = () =>
        plots === undefined
          ? [...document.querySelectorAll('button[aria-pressed]')].some((b) => /^(Pause|Resume)$/.test(b.textContent.trim()) && b.getAttribute('aria-pressed') === String(paused))
          : document.querySelectorAll('[data-series]').length === plots
      P.clickAt = null
      const look = () => {
        if (P.clickAt !== null && done()) {
          // the frame that paints it: a task after the next animation frame
          requestAnimationFrame(() => {
            const c = new MessageChannel()
            c.port1.onmessage = () => resolve(performance.now() - P.clickAt)
            c.port2.postMessage(0)
          })
        } else requestAnimationFrame(look)
      }
      look()
    })
}

const quantile = (list, q) => {
  const s = [...list].sort((a, b) => a - b)
  return s.length ? s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] : NaN
}
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '–')

/** Opens the workbench on a bridge of `channels`. The worker's message handler is timed. `watch` also runs in the page before anything else. */
async function openWorkbench(browser, url, channels, watch) {
  const fake = new FakeV2Bridge({ protocols: [1, 2], channels, helloExtra: hello })
  const bridge = await serve(fake)
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  await guardCsp(context)
  await context.addInitScript(instrument)
  if (watch) await context.addInitScript(watch)
  await context.addInitScript(() => {
    try {
      localStorage.setItem('roco.tour.v1', '1')
      localStorage.setItem('roco.ui.v1', JSON.stringify({ theme: 'dark', scene3d: 'full', intros: ['run', 'analyze', 'review'] }))
    } catch {
      /* storage blocked */
    }
  })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto(url.replace('?demo=1', '?ws=' + encodeURIComponent(bridge.url)))
  await page.locator('button[data-action=topics]').click({ timeout: PAGE_READY_MS })
  await page.waitForSelector('table tbody tr', { timeout: 20000 })
  const cdp = await context.newCDPSession(page)
  await cdp.send('Performance.enable')
  const worker = page.workers().find((w) => /topicWorker/.test(w.url()))
  if (!worker) throw new Error('the topic worker is not running')
  await worker.evaluate(() => {
    const handle = self.onmessage
    self.__perf = { ms: 0, records: 0, bytes: 0 }
    self.onmessage = (e) => {
      const at = performance.now()
      if (e.data.type === 'live-records') {
        self.__perf.records += e.data.records.length
        for (const r of e.data.records) self.__perf.bytes += r.data.length
      }
      handle(e)
      self.__perf.ms += performance.now() - at
    }
  })
  return {
    page,
    fake,
    worker,
    cdp,
    errors,
    async close() {
      await context.close()
      bridge.close()
    },
  }
}

/** Plots the 20 fields through the field search, as a person would. */
async function plotFields(w) {
  const box = w.page.locator('#field-search')
  for (const [topic, path] of FIELDS) {
    await box.fill(`${topic} ${path}`)
    await w.page.getByRole('button', { name: `Plot ${topic} ${path}`, exact: true }).click()
  }
  await box.fill('')
  await w.page.waitForFunction((n) => document.querySelectorAll('[data-series]').length === n, FIELDS.length, { timeout: 20000 })
}

const metrics = async (w) => {
  const { metrics: m } = await w.cdp.send('Performance.getMetrics')
  return { ...Object.fromEntries(m.map((x) => [x.name, x.value])), worker: await w.worker.evaluate(() => self.__perf.ms) }
}

/** Frame times and the main thread's and worker's work over `s` seconds. */
async function measureFrames(w, s) {
  await w.page.evaluate(() => (window.__perf.frames.length = 0))
  const a = await metrics(w)
  const at = performance.now()
  await sleep(s * 1000)
  const frames = await w.page.evaluate(() => window.__perf.frames.splice(0))
  const span = (performance.now() - at) / 1000
  const b = await metrics(w)
  const per = (k) => ((b[k] - a[k]) * 1000) / span
  return {
    fps: frames.length / span,
    p50: quantile(frames, 0.5),
    p99: quantile(frames, 0.99),
    max: Math.max(...frames),
    busy: per('TaskDuration'),
    script: per('ScriptDuration'),
    style: per('RecalcStyleDuration') + per('LayoutDuration'),
    worker: (b.worker - a.worker) / span,
  }
}

const printFrames = (name, m) => {
  console.log(`${name}`)
  console.log(`  frames          ${f1(m.fps)} per second; time between two: median ${f1(m.p50)} ms, p99 ${f1(m.p99)} ms, longest ${f1(m.max)} ms`)
  console.log(`  main thread     ${f1(m.busy)} ms of work per second (scripts ${f1(m.script)}, style and layout ${f1(m.style)})`)
  console.log(`  decode worker   ${f1(m.worker)} ms of message handling per second (sending results is not counted)`)
}

/** The delay from a click to its painted result, over the controls people use while data flows. */
async function measureClicks(w, rounds = 8) {
  const { page } = w
  const last = FIELDS[FIELDS.length - 1]
  const remove = page.getByRole('button', { name: new RegExp(`^Remove ${last[0]} ${last[1].replaceAll('.', '\\.')}`) })
  const add = page.getByRole('button', { name: `Plot ${last[0]} ${last[1]}`, exact: true })
  await page.locator('#field-search').fill(`${last[0]} ${last[1]}`)
  await add.first().waitFor()
  const steps = [
    ['pause', page.getByRole('button', { name: 'Pause', exact: true }), { paused: true }],
    ['resume', page.getByRole('button', { name: 'Resume', exact: true }), { paused: false }],
    ['remove a plot', remove, { plots: FIELDS.length - 1 }],
    ['add a plot', add.first(), { plots: FIELDS.length }],
  ]
  const all = []
  const by = new Map(steps.map(([n]) => [n, []]))
  for (let i = 0; i < rounds; i++) {
    for (const [name, button, done] of steps) {
      const result = page.evaluate((d) => window.__perf.until(d), done).catch((e) => e)
      await button.click({ timeout: 10000 })
      const ms = await result
      if (typeof ms !== 'number') throw ms
      all.push(ms)
      by.get(name).push(ms)
    }
  }
  await page.locator('#field-search').fill('')
  return { p50: quantile(all, 0.5), p95: quantile(all, 0.95), max: Math.max(...all), by }
}

/** Heap of the page in MB after a full collection, so what is counted is what is kept. */
async function heap(w) {
  await w.cdp.send('HeapProfiler.collectGarbage')
  const u = await w.cdp.send('Runtime.getHeapUsage')
  return (u.usedSize + (u.backingStorageSize ?? 0)) / 1048576
}

// --- the parts ----------------------------------------------------------------------------------------------------------------

const { check, finish } = tally()
const { url, browser, close } = await startBrowser('perf-workbench', undefined, gpu, visible)
const results = {}
const noErrors = (name, w) => check(w.errors.length === 0, `${name}: page errors: ${w.errors.slice(0, 2).join(' | ')}`)

async function plots() {
  const w = await openWorkbench(browser, url, TOPICS)
  const stop = play(w.fake)
  await plotFields(w)
  await sleep(3000)
  results.plots = await measureFrames(w, 10)
  printFrames('plots: 20 fields, no 3D view', results.plots)
  const c = (results.clicks = await measureClicks(w))
  console.log(`  click to result median ${f1(c.p50)} ms, p95 ${f1(c.p95)} ms, longest ${f1(c.max)} ms (${[...c.by].map(([n, l]) => `${n} ${f1(quantile(l, 0.5))}`).join(', ')})`)
  // the rings hold 4096 points: Imu fills one in 41 s, and their memory is taken when they are made, so the heap should not move
  const start = performance.now()
  const samples = [await heap(w)]
  while ((performance.now() - start) / 1000 < seconds) {
    await sleep(Math.min(5000, seconds * 1000 - (performance.now() - start) + 1))
    samples.push(await heap(w))
  }
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length
  // a collection sometimes leaves a buffer for the next one, so growth is judged on the lowest of the first and of the last third
  const third = Math.ceil(samples.length / 3)
  const growth = Math.min(...samples.slice(-third)) - Math.min(...samples.slice(0, third))
  results.heap = { growth, swing: Math.max(...samples.map((x) => Math.abs(x - mean) / mean)) * 100 }
  console.log(`  heap            ${f1(samples[0])} MB, then ${samples.slice(1).map(f1).join(' ')} (grew ${growth.toFixed(2)} MB; furthest from the mean: ${f1(results.heap.swing)} %)`)
  stop()
  noErrors('plots', w)
  await w.close()
}

/** Lets the joint topic move the 3D model, and waits until the model is there. */
async function showModel(w) {
  await w.page.locator('label', { hasText: /^Joint topic/ }).locator('select').selectOption(JOINT_TOPIC)
  await w.page.getByRole('button', { name: 'Use this mapping' }).click()
  const canvas = w.page.locator('canvas[data-engine]')
  await canvas.waitFor({ timeout: PAGE_READY_MS })
  await canvas.scrollIntoViewIfNeeded()
  await w.page.getByText('Loading robot model…').waitFor({ state: 'detached', timeout: PAGE_READY_MS }).catch(() => {})
  await sleep(4000)
}

async function model() {
  const w = await openWorkbench(browser, url, TOPICS)
  const stop = play(w.fake)
  await plotFields(w)
  await showModel(w)
  const renderer = await w.page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2')
    const info = gl?.getExtension('WEBGL_debug_renderer_info')
    return gl ? String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : 'none'
  })
  results.model = await measureFrames(w, 10)
  printFrames(`model: 20 fields and the 3D model, drawn by ${renderer}`, results.model)
  stop()
  noErrors('model', w)
  await w.close()
}

async function throttle() {
  const w = await openWorkbench(browser, url, TOPICS)
  const stop = play(w.fake)
  await plotFields(w)
  await w.cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await sleep(2000)
  results.throttle = await measureFrames(w, 10)
  printFrames('throttle: 20 fields, no 3D view, CPU slowed 4 times', results.throttle)
  stop()
  noErrors('throttle', w)
  await w.close()
}

/** Runs in the page before anything else: keeps when each of the three views first showed a message of the joint topic, by its number. */
function watchViews() {
  const P = (window.__seen = { on: false, inspector: [], plot: [], model: [] })
  // three.js tells its developer tools of every scene; the number is read where the picture is drawn, not where the pose is set
  window.__THREE_DEVTOOLS__ = new EventTarget()
  window.__THREE_DEVTOOLS__.addEventListener('observe', (e) => {
    if (!e.detail.isScene) return
    e.detail.onAfterRender = () => {
      const knee = e.detail.getObjectByName('left_knee_joint')
      if (knee?.jointValue) P.drawnModel = Math.round(knee.jointValue[0] / 0.0002)
    }
  })
  // the canvas of a plot is drawn after its text changed; `restore` is the last thing its drawing does
  const restore = CanvasRenderingContext2D.prototype.restore
  CanvasRenderingContext2D.prototype.restore = function () {
    restore.call(this)
    const latest = this.canvas.closest?.('[data-series="/joint_states|effort[0]"]')?.querySelector('[data-latest]')?.dataset.latest
    if (latest !== undefined) P.drawnPlot = Number(latest)
  }
  const last = {}
  const look = () => {
    // what stands in the page now is painted in this frame; what is drawn on a canvas in this frame is known only after it
    const text = document.querySelector('[data-value="effort[0]"]')?.textContent
    const c = new MessageChannel()
    c.port1.onmessage = () => {
      const at = Date.now()
      for (const [view, n] of [['inspector', text === undefined ? NaN : Number(text)], ['plot', P.drawnPlot], ['model', P.drawnModel]]) {
        if (!P.on || !Number.isFinite(n) || n === last[view]) continue
        last[view] = n
        P[view].push([n, at])
      }
    }
    c.port2.postMessage(0)
    requestAnimationFrame(look)
  }
  requestAnimationFrame(look)
}

/**
 * The delay from the bridge's stamp to the picture. Every joint message carries its number: as its first effort, for the inspector and the
 * plot, and as the angle of the left knee. A message counts as shown at the first frame that shows it or a later one.
 */
async function latency() {
  const w = await openWorkbench(browser, url, TOPICS, watchViews)
  const joints = TOPICS.find((t) => t.topic === JOINT_TOPIC)
  const knee = names.indexOf('left_knee_joint')
  const still = names.map(() => 0)
  const make = (n) => ({ header: stamp(1000), name: names, position: still.with(knee, n * 0.0002), velocity: [], effort: [n] })
  const stop = play(w.fake, (n) => T.encode(JOINT_SCHEMA, make(n)))
  const span = 20
  const measure = async (title, views) => {
    await w.page.evaluate(() => {
      for (const k of ['inspector', 'plot', 'model']) window.__seen[k].length = 0
      window.__seen.on = true
    })
    await sleep(span * 1000)
    const seen = await w.page.evaluate(() => {
      window.__seen.on = false
      return { inspector: window.__seen.inspector, plot: window.__seen.plot, model: window.__seen.model }
    })
    console.log(title)
    for (const view of views) {
      const list = []
      let next = seen[view][0]?.[0] + 1 // the first one seen may have been on the screen before
      for (const [n, at] of seen[view].slice(1)) for (; next <= n; next++) list.push(at - (stop.baseMs + (next / joints.rateHz) * 1000))
      console.log(`  ${view.padEnd(15)} median ${f1(quantile(list, 0.5))} ms, p99 ${f1(quantile(list, 0.99))} ms, longest ${f1(Math.max(...list))} ms (${list.length} messages, ${seen[view].length} pictures)`)
      check(list.length > span * joints.rateHz * 0.9, `latency: only ${list.length} messages were seen in the ${view} in ${span} s`)
      check(Math.min(...list) >= 0, `latency: a message was seen in the ${view} before the bridge had it (${f1(Math.min(...list))} ms)`)
    }
  }
  await plotFields(w)
  await w.page.getByRole('button', { name: `Show ${JOINT_TOPIC}`, exact: true }).click()
  await w.page.getByRole('button', { name: /^effort, / }).click()
  await w.page.getByRole('button', { name: 'Plot effort[0]', exact: true }).click()
  await sleep(2000)
  await measure('latency: 21 fields, no 3D view', ['inspector', 'plot'])
  await showModel(w)
  await measure('latency: 21 fields and the 3D model', ['inspector', 'plot', 'model'])
  stop()
  noErrors('latency', w)
  await w.close()
}

async function ceiling() {
  const kinds = [
    ['image 640x480 rgb8', 921600, IMAGE, 'sensor_msgs/msg/Image', (data) => ({ header: stamp(1000), height: 480, width: 640, encoding: 'rgb8', is_bigendian: 0, step: 1920, data })],
    ['cloud of 65536 points', 1048576, CLOUD, 'sensor_msgs/msg/PointCloud2', (data) => ({ header: stamp(1000), height: 1, width: 65536, fields: ['x', 'y', 'z', 'intensity'].map((name, i) => ({ name, offset: i * 4, datatype: 7, count: 1 })), is_bigendian: false, point_step: 16, row_step: 1048576, data, is_dense: true })],
  ]
  results.ceiling = {}
  for (const [name, size, schema, type, make] of kinds) {
    const w = await openWorkbench(browser, url, [{ id: 1, topic: '/big', type, schema, rateHz: 30 }])
    const payload = T.encode(schema, make(new Uint8Array(size).fill(7)))
    await w.page.locator('table tbody tr button').click()
    while (!w.fake.v2clients().some((c) => c.subs.size > 0)) await sleep(20)
    const client = w.fake.v2clients().find((c) => c.subs.size > 0)
    const sub = [...client.subs.keys()][0]
    const batch = (i) => encodeBatch([{ sub, ns: 1000n * 1000000000n + BigInt(i) * 1000000n, payload }])
    let i = 0
    let best = 0
    for (const target of [10, 25, 50, 100, 200, 400, 800]) {
      const before = await w.worker.evaluate(() => self.__perf.records)
      await w.page.evaluate(() => (window.__perf.frames.length = 0))
      const every = (payload.length / (target * 1048576)) * 1000
      const start = performance.now()
      let sent = 0
      let behind = 0
      while (performance.now() - start < 3000) {
        while (sent * every < performance.now() - start) {
          // a socket that is not emptied means the page does not keep up; stop there instead of filling this program's memory
          if (client.socket.writableLength > 64 * 1048576) break
          client.transport.send(batch(i++))
          sent++
        }
        behind = Math.max(behind, client.socket.writableLength)
        await sleep(2)
      }
      const until = performance.now() + 300
      let got = 0
      while (got < sent && performance.now() < until) {
        await sleep(20)
        got = (await w.worker.evaluate(() => self.__perf.records)) - before
      }
      const rate = (sent * payload.length) / 1048576 / 3
      const frames = await w.page.evaluate(() => window.__perf.frames.splice(0))
      const ok = got === sent && rate > target * 0.95
      console.log(`ceiling: ${name}, ${f1(rate)} MB/s of ${target} asked: ${got} of ${sent} messages taken, frame p99 ${f1(quantile(frames, 0.99))} ms${ok ? '' : '  <- not kept up'}`)
      if (!ok) break
      best = rate
    }
    results.ceiling[name] = best
    noErrors('ceiling', w)
    await w.close()
  }
}

/** What the page and its workers hold now, in MB, by name. Nothing is collected first, so a peak of these includes what is not yet freed. */
async function heaps(page, cdp) {
  const usage = async (send) => {
    const u = await send('Runtime.getHeapUsage')
    return (u.usedSize + (u.backingStorageSize ?? 0)) / 1048576
  }
  return { page: await usage((m) => cdp.send(m)), ...Object.fromEntries(await Promise.all([...page.workerSends].map(async ([id, send]) => [id, await usage(send)]))) }
}

/** Lets the page's workers answer DevTools commands: Playwright has no session of its own for a worker. */
async function watchWorkers(page, cdp) {
  page.workerSends = new Map()
  const waiting = new Map()
  let next = 1
  cdp.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
    if (targetInfo.type !== 'worker') return
    page.workerSends.set(`worker ${page.workerSends.size + 1}`, (method) => {
      const id = next++
      return new Promise((resolve, reject) => {
        waiting.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)))
        cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method }) }).catch(reject)
      })
    })
  })
  cdp.on('Target.receivedMessageFromTarget', ({ message }) => {
    const m = JSON.parse(message)
    waiting.get(m.id)?.(m)
    waiting.delete(m.id)
  })
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false })
}

/** Opens a large recording the way a person does, plots `/x`, jumps to random places, then plays for --seconds at 1x and at 8x. */
async function mcap() {
  const dir = mkdtempSync(join(tmpdir(), 'roco-perf-'))
  try {
    const free = statfsSync(dir)
    if (free.bavail * free.bsize < mcapMb * 1048576 * 2) throw new Error('mcap: not enough free disk for the recording')
    const file = join(dir, 'large.mcap')
    const messages = await writeMcap(file, mcapMb * 1048576, summary)
    const size = statSync(file).size
    const page = await openStart(browser, url, 1440, 900, 'dark')
    const cdp = await page.context().newCDPSession(page)
    await watchWorkers(page, cdp)
    const p = playerOf(page)
    const at = performance.now()
    const since = () => (performance.now() - at) / 1000
    await page.locator('input[type=file][accept=".mcap"]').setInputFiles(file)
    await page.waitForSelector('table tbody tr', { timeout: 120000 })
    const list = since()
    const plotX = page.getByRole('button', { name: 'Plot /x x', exact: true })
    await page.locator('#field-search').fill('/x x')
    await plotX.click({ timeout: 60000 })
    await p.btn('Play').click()
    if (!(await p.until(async () => (await p.plot('/x'))?.points >= 2, 60000))) throw new Error('mcap: the plot of /x stayed empty')
    const first = since()
    console.log(`mcap: ${f1(size / 1048576)} MB${summary ? '' : ' without a summary'}${overlap ? ', chunks overlapping' : ''}${zstd ? ', zstd' : ''}, ${messages} messages: topics listed after ${f1(list)} s, first plot after ${f1(first)} s`)
    check(first <= MCAP.firstPlot, `mcap: the first plot took ${f1(first)} s, at most ${MCAP.firstPlot} s`)

    if (!(await p.until(() => p.slider.isEnabled(), 180000))) throw new Error('mcap: the position slider stayed off')
    const ready = since()
    if (await p.btn('Pause').isVisible()) await p.btn('Pause').click()
    const seeks = []
    let to = 0
    while (seeks.length < 20) {
      const next = Math.random()
      if (Math.abs(next - to) < 0.03) continue // a press on the thumb itself takes hold of it and moves nothing
      seeks.push(await seekTo(page, p, (to = next)))
    }
    console.log(`mcap: jumping possible after ${f1(ready)} s; 20 random positions: p50 ${f1(quantile(seeks, 0.5))} ms, p95 ${f1(quantile(seeks, 0.95))} ms, longest ${f1(Math.max(...seeks))} ms`)

    const peaks = {}
    for (const speed of [1, 8]) {
      await p.slider.press('Home')
      if (!(await p.until(async () => (await p.at()) === 0 && !/Seeking/.test(await p.doing())))) throw new Error('mcap: the Home key did not go to the start')
      await p.speed.selectOption(String(speed))
      const peak = { all: 0 }
      let slow = 0
      let looks = 0
      let played = 0
      let last = await p.at()
      for (const end = performance.now() + seconds * 1000; performance.now() < end; await sleep(500)) {
        for (const name of ['Play', 'Play again']) if (await p.btn(name).isVisible()) await p.btn(name).click()
        const h = await heaps(page, cdp)
        const all = Object.values(h).reduce((a, b) => a + b, 0)
        for (const [name, mb] of [...Object.entries(h), ['all', all]]) peak[name] = Math.max(peak[name] ?? 0, mb)
        const now = await p.at()
        if (now > last) played += now - last
        last = now
        looks++
        if (/slower/.test(await p.doing())) slow++
      }
      if (await p.btn('Pause').isVisible()) await p.btn('Pause').click()
      peaks[speed] = peak
      console.log(`mcap: ${seconds} s at ${speed}x: ${f1(played)} s of the recording played, "slower than asked" in ${slow} of ${looks} looks; heap peak ${f1(peak.all)} MB (${Object.entries(peak).filter(([n]) => n !== 'all').map(([n, mb]) => `${n} ${f1(mb)}`).join(', ')})`)
      check(Object.keys(peak).length === 5, `mcap: the heap of the page and of its three workers (the file, the recording's messages, the bridge's) is measured (${Object.keys(peak).join(', ')})`)
      check(played > seconds * 0.5, `mcap: only ${f1(played)} s were played at ${speed}x in ${seconds} s`)
      check(peak.all <= MCAP.heap, `mcap: the heap reached ${f1(peak.all)} MB at ${speed}x, at most ${MCAP.heap} MB`)
    }
    results.mcap = { list, first, ready, seeks, peaks }
    check(page.errors.length === 0, `mcap: page errors: ${page.errors.slice(0, 2).join(' | ')}`)
    await page.context().close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Clicks on the position slider at this fraction. Times it in the page, from the release to the plot that ends at the new position. */
async function seekTo(page, p, fraction) {
  await p.row.scrollIntoViewIfNeeded()
  const b = await p.slider.boundingBox()
  // the listener is in place before the click: both go to the page on their own way, and the click could arrive first
  await p.row.evaluate((row) => {
    const before = row.dataset.position
    window.__seek = new Promise((resolve, reject) => {
      setTimeout(() => reject(new Error('the jump did not end within 15 s')), 15000)
      row.querySelector('input[type=range]').addEventListener(
        'pointerup',
        () => {
          const from = performance.now()
          const look = () => {
            const ms = performance.now() - from
            const seeking = /Seeking/.test(row.querySelector('span[role=status]').textContent)
            const latest = Number(document.querySelector('li[data-series="/x|x"] [data-held]')?.dataset.latest ?? NaN)
            const right = Math.abs(latest - Number(row.dataset.position)) < 0.05
            const moved = row.dataset.position !== before
            if (moved && !seeking && right) resolve(ms)
            else if (ms > 10000) reject(new Error(`a jump from ${before} s did not end: at ${row.dataset.position} s, the plot at ${latest} s, ${seeking ? '' : 'not '}seeking`))
            else requestAnimationFrame(look)
          }
          requestAnimationFrame(look)
        },
        { once: true, capture: true },
      )
    })
  })
  await page.mouse.click(b.x + 8 + (b.width - 16) * fraction, b.y + b.height / 2)
  return page.evaluate(() => window.__seek)
}

/** Writes a recording of about `bytes` straight to disk: one 1 MB message per 100 small ones, 10 MB a second. `x` is the time in seconds. With
 * --overlap four 60 MB chunks (6060 messages each) take turns over the same 24 s. With --zstd the 1 MB messages are noise that packs to half. */
async function writeMcap(path, bytes, summary) {
  const out = createWriteStream(path)
  let at = 0n
  const { McapWriter } = await import('@mcap/core')
  const w = new McapWriter({
    writable: {
      position: () => at,
      write: async (b) => {
        at += BigInt(b.length)
        if (!out.write(Buffer.from(b))) await new Promise((r) => out.once('drain', r))
      },
    },
    chunkSize: (overlap ? 60 : 4) * 1048576,
    compressChunk: zstd ? (chunk) => ({ compression: 'zstd', compressedData: zstdCompressSync(chunk) }) : undefined,
    useStatistics: summary,
    useSummaryOffsets: summary,
    useChunkIndex: summary,
    useMessageIndex: summary,
  })
  await w.start({ profile: 'ros2', library: 'perf-workbench' })
  const channel = async (topic, name, schema) => w.registerChannel({ topic, schemaId: await w.registerSchema({ name, encoding: 'ros2msg', data: new TextEncoder().encode(schema) }), messageEncoding: 'cdr', metadata: new Map() })
  const small = await channel('/x', 'check/X', T.FIXTURE_SCHEMA)
  const big = await channel('/big', 'check/Big', 'uint8[] data\n')
  const bytesOfBig = new Uint8Array(1048576).fill(3)
  const plain = T.encode('uint8[] data\n', { data: bytesOfBig })
  const noise = () => T.encode('uint8[] data\n', { data: randomFillSync(bytesOfBig).map((b) => b & 15) })
  let n = 0
  while (at < BigInt(bytes)) {
    const isBig = n % 101 === 100
    const chunk = Math.floor(n / 6060)
    const ms = overlap ? Math.floor(chunk / 4) * 24240 + (n % 6060) * 4 + (chunk % 4) : n
    const time = 1_700_000_000_000_000_000n + BigInt(ms) * 1_000_000n
    await w.addMessage({ channelId: isBig ? big : small, sequence: n, logTime: time, publishTime: time, data: isBig ? (zstd ? noise() : plain) : T.encode(T.FIXTURE_SCHEMA, { x: ms / 1000 }) })
    n++
  }
  await w.end()
  await new Promise((r, no) => out.end((e) => (e ? no(e) : r())))
  return n
}

console.log(`perf-workbench: ${cpus().length} CPUs, load ${loadavg()[0].toFixed(1)}, ${visible ? 'a visible window' : gpu ? 'this PC\'s graphics' : 'software drawing'}`)
try {
  for (const p of parts) await { plots, model, throttle, ceiling, latency, mcap }[p]()
} finally {
  await close()
}
console.log(`load at the end ${loadavg()[0].toFixed(1)}`)
if (ci && results.plots) {
  const { plots: p, clicks, heap: h } = results
  for (const [what, value, limit, unit] of [
    ['time between two frames, p99', p.p99, BUDGET.p99, 'ms'],
    ['main thread', p.busy, BUDGET.busy, 'ms of work per second'],
    ['decode worker, message handling', p.worker, BUDGET.worker, 'ms per second'],
    ['click to result, p95', clicks.p95, BUDGET.click, 'ms'],
    ['heap growth', h.growth, BUDGET.growth, 'MB'],
  ]) check(value <= limit, `over the budget: ${what} is ${f1(value)}, at most ${limit} ${unit}`)
}
finish('perf-workbench')
