// The workbench's page-side state for topics: what the source lists, what is shown, the newest message of each shown topic, the
// plotted fields' rings, and the notes. It owns one source (a bridge or a recording) and one decoding worker and joins them, with a bound at the
// seam: messages wait in PendingRecords (bounded) until the worker has taken the last ones, so nothing queues up while it is busy.
// `subscribe` and `getSnapshot` are made for React's useSyncExternalStore; listeners are told at most 30 times a second.
import { partText, whyNotLoaded, workerFailure } from '../utils/loadPart.ts'
import type { TopicReply, TopicRequest } from '../workers/topicWorker'
import { BridgeV2Source, type BridgeV2Options } from './bridgeV2.ts'
import { FieldRings } from './fieldRing.ts'
import type { LiveResult } from './liveDecoder.ts'
import { PendingRecords } from './pending.ts'
import type { SourceEvents, SourceRecord, SourceState, TopicSource } from './source.ts'
import type { ChannelInfo } from './types.ts'
import { G1_TICK_OFFSET, WIRE, type SubscriptionStats } from './wire.ts'

/** The part of a Worker the store uses, so a check can stand in for it. */
export interface WorkerLike {
  postMessage(message: TopicRequest, transfer?: Transferable[]): void
  onmessage: ((e: { data: TopicReply }) => void) | null
  /** The worker died (an uncaught error), or its file could not be loaded. */
  onerror: ((e: unknown) => void) | null
  terminate(): void
}

export interface ShownTopic {
  topic: string
  maxHz: number
  /** The bridge no longer lists it. The subscription is kept and resumes if the topic comes back. */
  gone: boolean
  rateHz?: number
  forwarded: number
  droppedByRate: number
  /** Left out by the bridge because the byte cap or the link had no room: a newer message took their place. */
  droppedByLink: number
  oversize: number
  /** Dropped on this page because the worker had not taken the earlier ones. */
  droppedByPage: number
  decodeErrors: number
  /** Payload bytes received for it on this connection, and when (`performance.now()`) the last message came; the list turns these into bandwidth and age. */
  bytes: number
  lastMs: number | null
}

export interface LatestMessage {
  receiveNs: bigint
  value: unknown
}

/** A plotted field: its topic and path. The points are in `rings` under the key `topic|path`. */
export interface PlotRef {
  topic: string
  path: string
  key: string
}

/** The newest joints of the topic that moves the 3D model. `names` stays the same array while the names do. */
export interface TopicJoints {
  topic: string
  receiveNs: bigint
  names: readonly string[]
  positions: Float64Array
}

export interface TopicSnapshot {
  version: number
  state: SourceState
  stateNote: string | undefined
  /** How old the data is when it reaches the page, ms. 0 for a recording. */
  delayMs: number
  /** Sorted by topic name. */
  channels: ChannelInfo[]
  shown: ShownTopic[]
  /** The plotted fields, oldest first. */
  plotted: PlotRef[]
  latest: ReadonlyMap<string, LatestMessage>
  /** The topic chosen to move the 3D model, and its joints once a message came. */
  jointTopic: string | null
  joints: TopicJoints | null
  /** The newest few notes, oldest first. */
  notes: string[]
  /** The decoder died or could not be loaded, and only a reload brings it back: what to tell the user. Null while it runs. */
  decoderStopped: string | null
  /** The bridge sent its G1 frame on this socket (subscription id 0), and this is the tick of the first one. Null until then. */
  g1: { tick: number } | null
}

export const NOTIFY_EVERY_MS = 33
const MAX_NOTES = 8

/** A source as the store uses it. */
export interface StoreSource extends TopicSource {
  subscriptions(): { id: number; topic: string; channelId: number; maxHz: number }[]
  /** What is shown, plotted or moving the model changed. A source that can read the past again fills it in; a live bridge has only its newest G1 frame. */
  refresh?(): void
}

/** What the store offers a source that can jump in time and must not be faster than the decoder. */
export interface StoreHooks {
  /** The decoder is running, has nothing in hand, and nothing waits for it. */
  idle(): boolean
  /** Called each time the store becomes idle. */
  onIdle(fn: () => void): void
  onDecoderStopped(fn: () => void): void
  /** The source jumps: every point and message so far goes. The page keeps the old newest messages and joints until `settle`. */
  reset(): void
  /** The messages of the jump are all in: show the newest message and joints among them, once. */
  settle(): void
}

/** The store reads a bridge, or the source that `makeSource` makes. */
export type TopicStoreOptions = { makeWorker: () => WorkerLike } & (
  | { bridge: Omit<BridgeV2Options, 'events'> }
  | { makeSource: (events: SourceEvents, hooks: StoreHooks) => StoreSource }
)

export class TopicStore {
  /** The plotted fields' points. Read by the plot; written here as results come back. */
  readonly rings = new FieldRings()
  readonly pending = new PendingRecords()
  private source: StoreSource
  private worker: WorkerLike | null = null
  private makeWorker: () => WorkerLike
  private listeners = new Set<() => void>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private snapshot: TopicSnapshot
  private state: SourceState = 'idle'
  private stateNote: string | undefined
  private delayMs = 0
  private channels: ChannelInfo[] = []
  private shown = new Map<string, number>()
  private plotted = new Map<string, Set<string>>()
  private latest = new Map<string, LatestMessage>()
  private jointTopic: string | null = null
  private joints: TopicJoints | null = null
  /** The channel each shown topic had when it was last listed. Kept through the empty list a reconnect sends, so a type that changed meanwhile is still seen. */
  private known = new Map<string, ChannelInfo>()
  private stats = new Map<string, SubscriptionStats>()
  private rates = new Map<number, number>()
  private errorCount = new Map<string, number>()
  private traffic = new Map<string, { bytes: number; atMs: number }>()
  private notes: string[] = []
  private decoderStopped: string | null = null
  /** The worker that failed, until the store is closed or gets a new one. */
  private failed: WorkerLike | null = null
  private g1: { tick: number } | null = null
  private version = 0
  private inFlight = false
  /** Goes up at every reset. A result with an older one is from before a jump and is dropped. */
  private epoch = 0
  /** Between a reset and its settled result: the newest messages and joints of the jump, not on the page yet. */
  private held: { latest: Map<string, LatestMessage>; joints: TopicJoints | null } | null = null
  private idleListener: (() => void) | null = null
  private stoppedListener: (() => void) | null = null
  /** Messages handed to the worker, for the checks. */
  handed = 0

  constructor(o: TopicStoreOptions) {
    this.makeWorker = o.makeWorker
    const events: SourceEvents = {
      state: (s, note) => {
        this.state = s
        this.stateNote = note
        this.delayMs = 0
        if (s === 'idle' || s === 'unsupported' || s === 'reconnecting') {
          this.stats.clear()
          this.traffic.clear()
          this.pending.clear()
          this.g1 = null
          // the newest message belonged to a connection that ended; the inspector would show it as if it were current
          this.latest.clear()
        }
        this.changed()
      },
      channels: (list) => {
        this.channels = [...list].sort((a, b) => (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0))
        this.checkTypes(list)
        // also when a connection ends: the source then sends an empty list
        if (!list.some((c) => c.topic === this.jointTopic)) this.joints = null
        this.rates = new Map(list.flatMap((c) => (c.rateHz === undefined ? [] : [[c.id, c.rateHz] as [number, number]])))
        this.syncWorker()
        this.changed()
      },
      g1Frame: (frame) => {
        this.g1 = { tick: new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(G1_TICK_OFFSET, true) }
        this.changed()
      },
      records: (records) => this.onRecords(records),
      stats: (rates, subs) => {
        this.rates = new Map(rates)
        this.stats.clear()
        for (const s of subs.values()) this.stats.set(s.topic, s)
        this.changed()
      },
      delay: (ms) => {
        if (ms === this.delayMs) return
        this.delayMs = ms
        this.changed()
      },
      note: (text) => this.note(text),
    }
    const hooks: StoreHooks = {
      idle: () => this.idle(),
      onIdle: (fn) => (this.idleListener = fn),
      onDecoderStopped: (fn) => (this.stoppedListener = fn),
      reset: () => this.reset(),
      settle: () => this.worker?.postMessage({ type: 'live-flush', epoch: this.epoch }),
    }
    this.source = 'makeSource' in o ? o.makeSource(events, hooks) : new BridgeV2Source({ ...o.bridge, events })
    this.snapshot = this.build()
  }

  // --- React ------------------------------------------------------------------------------------------------------------------

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): TopicSnapshot => this.snapshot

  /** What is shown, plotted and moving the model right now. The snapshot can be up to NOTIFY_EVERY_MS old; applying a layout must not work from that. */
  liveState(): { shown: { topic: string; maxHz: number }[]; plotted: { topic: string; path: string }[]; jointTopic: string | null } {
    return {
      shown: [...this.shown].map(([topic, maxHz]) => ({ topic, maxHz })),
      plotted: [...this.plotted].flatMap(([topic, paths]) => [...paths].map((path) => ({ topic, path }))),
      jointTopic: this.jointTopic,
    }
  }

  /** Tells the listeners, at most once per NOTIFY_EVERY_MS, with a new snapshot (so React sees a new object only when there is news). */
  private changed(): void {
    if (this.timer !== null) return
    this.timer = setTimeout(() => this.tell(), NOTIFY_EVERY_MS)
  }

  private tell(): void {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.snapshot = this.build()
    for (const l of [...this.listeners]) l()
  }

  private build(): TopicSnapshot {
    const idOf = new Map(this.channels.map((c) => [c.topic, c.id]))
    const shown: ShownTopic[] = []
    for (const [topic, maxHz] of this.shown) {
      const id = idOf.get(topic)
      const s = this.stats.get(topic)
      const sub = this.source.subscriptions().find((x) => x.topic === topic)
      shown.push({
        topic,
        maxHz,
        gone: id === undefined,
        rateHz: id === undefined ? undefined : this.rates.get(id),
        forwarded: s?.forwarded ?? 0,
        droppedByRate: s?.droppedByRate ?? 0,
        droppedByLink: (s?.droppedByBytes ?? 0) + (s?.droppedByLag ?? 0),
        oversize: s?.oversize ?? 0,
        droppedByPage: sub ? (this.pending.droppedByPage.get(sub.id) ?? 0) : 0,
        decodeErrors: this.errorCount.get(topic) ?? 0,
        bytes: this.traffic.get(topic)?.bytes ?? 0,
        lastMs: this.traffic.get(topic)?.atMs ?? null,
      })
    }
    return {
      version: ++this.version,
      state: this.state,
      stateNote: this.stateNote,
      delayMs: this.delayMs,
      channels: this.channels,
      shown,
      plotted: [...this.plotted].flatMap(([topic, paths]) => [...paths].map((path) => ({ topic, path, key: `${topic}|${path}` }))),
      latest: new Map(this.latest),
      jointTopic: this.jointTopic,
      joints: this.joints,
      notes: [...this.notes],
      decoderStopped: this.decoderStopped,
      g1: this.g1,
    }
  }

  private note(text: string): void {
    if (this.notes[this.notes.length - 1] === text) return
    this.notes.push(text)
    if (this.notes.length > MAX_NOTES) this.notes.shift()
    this.changed()
  }

  // --- life -------------------------------------------------------------------------------------------------------------------

  open(): void {
    if (!this.worker) {
      const w = this.makeWorker()
      w.onmessage = (e) => this.onReply(e.data)
      w.onerror = (e) => {
        if (this.worker !== w) return
        // a worker that died answers nothing: without this the page would wait for its ack for ever and show nothing new
        w.terminate()
        this.worker = null
        this.inFlight = false
        this.pending.clear()
        this.joints = null
        // in the middle of a jump: what is on the page belongs to the time before it
        if (this.held) this.latest.clear()
        this.held = null
        this.failed = w
        if (workerFailure(e as Event) === 'crashed') this.decoderStopped = 'The topic decoder stopped; reload the page to restart it.'
        else
          void whyNotLoaded().then((why) => {
            if (this.failed !== w) return // the store was closed meanwhile
            this.decoderStopped = partText(why)
            this.changed()
          })
        this.changed()
        this.stoppedListener?.()
      }
      this.worker = w
      this.forgetFailure()
      this.syncWorker()
    }
    this.source.open()
  }

  close(): void {
    this.source.close()
    this.worker?.terminate()
    this.worker = null
    this.forgetFailure()
    this.inFlight = false
    this.held = null
    this.pending.clear()
    this.changed()
  }

  private forgetFailure(): void {
    this.failed = null
    this.decoderStopped = null
  }

  /** Stops the timer too, for a page that is being torn down. */
  dispose(): void {
    this.close()
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.listeners.clear()
  }

  // --- what is shown ----------------------------------------------------------------------------------------------------------

  show(topic: string, maxHz: number = WIRE.defaultHz): void {
    const same = this.shown.get(topic) === maxHz
    this.shown.set(topic, maxHz)
    const now = this.channels.find((c) => c.topic === topic)
    if (now && !this.known.has(topic)) this.known.set(topic, now)
    this.source.want(topic, maxHz)
    this.syncWorker()
    if (!same) this.source.refresh?.()
    this.changed()
  }

  hide(topic: string): void {
    this.shown.delete(topic)
    this.known.delete(topic)
    this.latest.delete(topic)
    this.errorCount.delete(topic)
    this.traffic.delete(topic)
    if (topic === this.jointTopic) {
      this.jointTopic = null
      this.joints = null
    }
    const sub = this.source.subscriptions().find((x) => x.topic === topic)
    this.source.unwant(topic)
    if (sub) this.pending.forget(sub.id)
    const paths = this.plotted.get(topic)
    for (const path of paths ?? []) this.rings.remove(`${topic}|${path}`)
    this.plotted.delete(topic)
    // the worker keeps decoding a plot until it is told it has none
    const id = this.channels.find((c) => c.topic === topic)?.id
    if (paths?.size && id !== undefined) this.worker?.postMessage({ type: 'live-plot', channelId: id, fields: [] })
    this.syncWorker()
    this.changed()
  }

  /** Plots a field of a shown topic. Returns false when 64 fields are plotted already. */
  plot(topic: string, path: string): boolean {
    if (!this.rings.get(`${topic}|${path}`)) return false
    let set = this.plotted.get(topic)
    if (!set) this.plotted.set(topic, (set = new Set()))
    const same = set.has(path)
    set.add(path)
    if (!this.shown.has(topic)) this.show(topic)
    else this.syncWorker()
    if (!same) this.source.refresh?.()
    this.changed()
    return true
  }

  unplot(topic: string, path: string): void {
    this.plotted.get(topic)?.delete(path)
    this.rings.remove(`${topic}|${path}`)
    this.syncWorker()
    this.changed()
  }

  /**
   * The topic whose joints move the 3D model (it is shown if it was not), or null for none. The listeners are told at once: the choice
   * is a control on the page, which must not show the old value until the next round.
   */
  mapJoints(topic: string | null): void {
    if (topic === this.jointTopic) return
    this.jointTopic = topic
    this.joints = null
    if (topic !== null && !this.shown.has(topic)) this.show(topic)
    else this.syncWorker()
    if (topic !== null) this.source.refresh?.()
    this.tell()
  }

  /** A shown topic that now has another type or schema: its newest value and its plots belong to the old one, so they go. */
  private checkTypes(list: ChannelInfo[]): void {
    for (const c of list) {
      if (!this.shown.has(c.topic)) continue
      const old = this.known.get(c.topic)
      this.known.set(c.topic, c)
      if (!old || (old.type === c.type && old.schema === c.schema && old.schemaEncoding === c.schemaEncoding && old.encoding === c.encoding)) continue
      this.latest.delete(c.topic)
      if (c.topic === this.jointTopic) this.joints = null
      this.errorCount.delete(c.topic)
      const paths = this.plotted.get(c.topic)
      for (const path of paths ?? []) this.rings.remove(`${c.topic}|${path}`)
      this.plotted.delete(c.topic)
      // the worker keeps a plot until it is told it has none (its decoder drops plots only when the topic changes, not the schema)
      if (paths?.size) this.worker?.postMessage({ type: 'live-plot', channelId: c.id, fields: [] })
      this.note(`${c.topic} changed type; its plots were removed.`)
    }
  }

  /** Tells the worker the topic list, what is inspected, what is plotted and what moves the model. Cheap, and sent whenever any of them changes. */
  private syncWorker(): void {
    const w = this.worker
    if (!w) return
    const idOf = new Map(this.channels.map((c) => [c.topic, c.id]))
    w.postMessage({ type: 'live-channels', channels: this.channels })
    w.postMessage({ type: 'live-inspect', ids: [...this.shown.keys()].flatMap((t) => (idOf.has(t) ? [idOf.get(t) as number] : [])) })
    for (const [topic, paths] of this.plotted) {
      const id = idOf.get(topic)
      if (id !== undefined) w.postMessage({ type: 'live-plot', channelId: id, fields: [...paths].map((path) => ({ key: `${topic}|${path}`, path })) })
    }
    w.postMessage({ type: 'live-joints', channelId: this.jointTopic === null ? null : (idOf.get(this.jointTopic) ?? null) })
  }

  // --- messages ---------------------------------------------------------------------------------------------------------------

  private onRecords(records: SourceRecord[]): void {
    const topicOf = new Map(this.channels.map((c) => [c.id, c.topic]))
    const atMs = performance.now()
    for (const r of records) {
      this.pending.put(r)
      const topic = topicOf.get(r.channelId)
      if (topic) this.traffic.set(topic, { bytes: (this.traffic.get(topic)?.bytes ?? 0) + r.payload.length, atMs })
    }
    this.pump()
  }

  /** Hands the waiting messages to the worker when it is free. One batch is in the worker at a time. */
  private pump(): void {
    if (this.inFlight || !this.worker || this.pending.size === 0) return
    const taken = this.pending.take()
    const records = taken.map((r) => ({ channelId: r.channelId, receiveNs: r.receiveNs, data: r.payload }))
    this.inFlight = true
    this.handed += records.length
    this.worker.postMessage({ type: 'live-records', epoch: this.epoch, records }, records.map((r) => r.data.buffer as ArrayBuffer))
  }

  private idle(): boolean {
    return this.worker !== null && !this.inFlight && this.pending.size === 0
  }

  /** The source jumps to another time. What is shown, plotted and moving the model stays; the points, messages and errors go. */
  private reset(): void {
    this.epoch++
    for (const key of this.rings.keys()) this.rings.peek(key)?.clear()
    this.errorCount.clear()
    this.pending.take() // thrown away; unlike `clear` it keeps the counts of lost messages, whose subscriptions go on
    this.held = { latest: new Map(), joints: null }
    this.worker?.postMessage({ type: 'live-reset', epoch: this.epoch })
    this.changed()
  }

  private onReply(reply: TopicReply): void {
    if (reply.type === 'live-ack') {
      // also for a batch from before a reset: the worker is free again either way
      this.inFlight = false
      this.pump()
      if (this.idle()) this.idleListener?.()
    } else if (reply.type === 'live-result') {
      if (reply.epoch !== this.epoch) return
      if (reply.result) this.onResult(reply.result)
      if (reply.settled) this.showHeld()
    } else if (reply.type === 'live-failed') {
      this.note(reply.message)
    }
  }

  /** The end of a jump: its newest messages and joints replace the old ones. A topic without any has none now. */
  private showHeld(): void {
    const held = this.held
    if (!held) return
    this.held = null
    this.latest = new Map([...held.latest].filter(([topic]) => this.shown.has(topic)))
    this.joints = held.joints && held.joints.topic === this.jointTopic ? held.joints : null
    this.changed()
  }

  private onResult(result: LiveResult): void {
    // during a jump the newest message and joints are kept aside
    const held = this.held
    const latest = held ? held.latest : this.latest
    const topicOf = new Map(this.channels.map((c) => [c.id, c.topic]))
    for (const l of result.latest) {
      const topic = topicOf.get(l.channelId)
      if (topic && this.shown.has(topic)) latest.set(topic, { receiveNs: l.receiveNs, value: l.value })
    }
    const j = result.joints
    if (j && this.jointTopic !== null && topicOf.get(j.channelId) === this.jointTopic) {
      const old = (held?.joints ?? this.joints)?.names
      const names = old && old.length === j.names.length && old.every((n, i) => n === j.names[i]) ? old : j.names
      const joints = { topic: this.jointTopic, receiveNs: j.receiveNs, names, positions: j.positions }
      if (held) held.joints = joints
      else this.joints = joints
    }
    for (const p of result.points) {
      const ring = this.rings.peek(p.key) // only a field that is plotted now: a result for a removed one is dropped
      if (!ring) continue
      for (let i = 0; i < p.t.length; i++) ring.push(p.t[i], p.v[i])
    }
    for (const e of result.errors) {
      const topic = topicOf.get(e.channelId)
      if (!topic) continue
      this.errorCount.set(topic, (this.errorCount.get(topic) ?? 0) + e.count)
      this.note(`${topic}: ${e.message}`)
    }
    this.changed()
  }
}
