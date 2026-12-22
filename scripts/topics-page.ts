// The test page for scripts/check-topics-live.mjs: the workbench's live store, the real decoding worker and nothing else, served with a
// policy like the page's. It exposes a few helpers on `window` for the check to read. Not part of the app.
import { TopicStore, bridgeSocketAllowed, encodeClientMessage, type WorkerLike } from './topics-harness.ts'

const q = new URLSearchParams(location.search)
const hosted = q.get('hosted') === '1'
const slowMs = Number(q.get('slow') ?? 0)
const url = q.get('ws') ?? 'ws://localhost:8765'

const w = window as unknown as Record<string, unknown>
w.__violations = [] as string[]
document.addEventListener('securitypolicyviolation', (e) => (w.__violations as string[]).push(e.violatedDirective))

/** The real worker; with `?slow=ms` its acknowledgements arrive late, as when a busy worker is behind. */
function makeWorker(): WorkerLike {
  const real = new Worker('/worker.js', { type: 'module' })
  if (!slowMs) return real as unknown as WorkerLike
  const wrapper: WorkerLike = {
    postMessage: (m, t) => real.postMessage(m, t as Transferable[]),
    onmessage: null,
    terminate: () => real.terminate(),
  }
  real.onmessage = (e) => {
    if (e.data.type === 'live-ack') setTimeout(() => wrapper.onmessage?.(e), slowMs)
    else wrapper.onmessage?.(e)
  }
  return wrapper
}

const store = new TopicStore({
  bridge: { url, backoffMs: [100], helloTimeoutMs: 3000, allowed: () => bridgeSocketAllowed({ search: location.search, hosted }) },
  makeWorker,
})
w.__store = store
if (q.get('open') !== '0') store.open()

/** JSON for a decoded message: bigints as strings, typed arrays as plain arrays. */
const plain = (_: string, x: unknown): unknown => (typeof x === 'bigint' ? String(x) : ArrayBuffer.isView(x) && !(x instanceof DataView) ? Array.from(x as unknown as ArrayLike<number>) : x)

/** The snapshot as plain data (a Map and bigints do not cross the page boundary as they are). */
w.__snap = () => {
  const s = store.getSnapshot()
  return {
    state: s.state,
    note: s.stateNote ?? null,
    channels: s.channels.map((c) => ({ id: c.id, topic: c.topic, rateHz: c.rateHz ?? null })),
    shown: s.shown,
    latest: Object.fromEntries([...s.latest].map(([k, v]) => [k, { ns: String(v.receiveNs), text: JSON.stringify(v.value, plain) }])),
    notes: s.notes,
    g1: s.g1,
    joints: s.joints && { topic: s.joints.topic, ns: String(s.joints.receiveNs), names: s.joints.names, positions: Array.from(s.joints.positions) },
  }
}
w.__ring = (key: string) => {
  if (!store.rings.keys().includes(key)) return null
  const r = store.rings.get(key)
  if (!r) return null
  const win = r.window(-Infinity, Infinity)
  return { t: Array.from(win.t), v: Array.from(win.v) }
}
w.__pending = () => ({ size: store.pending.size, bytes: store.pending.bytes, dropped: [...store.pending.droppedByPage] })
w.__oversize = () => (store as unknown as { source: { oversizeDropped: number } }).source.oversizeDropped

/**
 * A pretend bug, for the negative test: an attempt to publish. The page must refuse to make the message. If it does not (a build with
 * the guard removed), the text is sent on the bridge socket's address, and the fake bridge sees a frame that is not allowed.
 */
w.__tryPublish = () => {
  try {
    const text = encodeClientMessage({ type: 'publish', topic: '/cmd', data: 1 })
    const s = new WebSocket(url)
    s.onopen = () => s.send(text)
    return 'sent'
  } catch {
    return 'refused'
  }
}

/** A raw socket for the binary round trip: sends these bytes, returns what the other side sent first and what it echoed. */
w.__roundTrip = (echoUrl: string, bytes: number[]) =>
  new Promise((resolve, reject) => {
    const s = new WebSocket(echoUrl)
    s.binaryType = 'arraybuffer'
    const got: number[][] = []
    s.onerror = () => reject(new Error('socket error'))
    s.onmessage = (e) => {
      if (!(e.data instanceof ArrayBuffer)) return reject(new Error('not binary'))
      got.push(Array.from(new Uint8Array(e.data)))
      if (got.length === 1) s.send(new Uint8Array(bytes))
      else {
        s.close()
        resolve(got)
      }
    }
  })
