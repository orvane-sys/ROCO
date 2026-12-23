// A recording as the workbench's source of topics. The file is read in a worker of its own; this asks it for the messages of the shown topics a
// little ahead of the position and hands them to the store when their time comes. It is never faster than the store's decoder: while that
// is busy the clock waits, so playback slows down and no message is dropped to keep pace. Every jump starts clean: the store forgets its
// points, then gets the messages of the window that ends at the new position. Nothing here talks to the network.
import type { TopicReply, TopicRequest, WireMessage } from '../workers/topicWorker'
import { SPEEDS, advance, type ClockState } from './recordingClock.ts'
import type { SourceEvents, SourceRecord } from './source.ts'
import type { StoreHooks, StoreSource } from './topicStore.ts'
import type { ChannelInfo } from './types.ts'
import { WIRE, clampHz } from './wire.ts'

export const PLAYBACK = {
  /** Read ahead of the position: at most this much time, and no further request once this many bytes wait. */
  aheadNs: 2_000_000_000n,
  aheadBytes: 32 * 1024 * 1024,
  /** Handed to the store at a time. Both are under the bounds in pending.ts, so nothing is dropped there. */
  batchMessages: 256,
  batchBytes: 16 * 1024 * 1024,
  /** One answer of the file worker. */
  readMessages: 4096,
  readBytes: 8 * 1024 * 1024,
  /** The window before a new position is read backwards until one of these is passed, so the oldest part is what is missing. */
  windowBytes: 64 * 1024 * 1024,
  windowMs: 1500,
  tickMs: 20,
  /** The listeners hear of a moving position at most this often; of anything else at once. */
  notifyMs: 50,
}
/** A request for less than this is not worth a turn of the worker, unless it reaches the end. */
const MIN_AHEAD_NS = PLAYBACK.aheadNs / 4n
/** Playback is called slow when it made less than this part of the asked speed over SLOW_OVER_MS. */
const SLOW_BELOW = 0.9
const SLOW_OVER_MS = 1000

export interface Transport {
  startNs: bigint
  /** While `scanning` is not null: the end of the part read so far. */
  endNs: bigint
  /** Every shown message up to here has been handed on. */
  positionNs: bigint
  speed: number
  playing: boolean
  ended: boolean
  /** The window before a new position is being read. */
  seeking: boolean
  /** Playing, but the file has not been read this far yet. */
  waiting: boolean
  /** The browser does not keep up with the asked speed. */
  slow: boolean
  /** How much of a file without an index has been read, 0 to 1. Until it is null, `seek` does nothing. */
  scanning: number | null
  /** False once the decoder died. */
  canPlay: boolean
  /** Why the plots start late, or why playback stopped. */
  note: string | null
}

export interface RecordingOptions {
  events: SourceEvents
  hooks: StoreHooks
  /** To the worker that reads the file. Its answers come in through `onReply`. */
  send: (request: TopicRequest) => void
  /** Seconds read before a new position. */
  windowS?: number
  /** For the checks. */
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}

/** Lets a topic through at most `maxHz` times a second. A message up to a tenth of the period early still passes, else a steady 50 Hz topic with some jitter would lose half its messages at 50 Hz. */
class Gate {
  private due = -Infinity
  private periodS: number
  constructor(maxHz: number) {
    this.periodS = 1 / maxHz
  }
  passes(t: number): boolean {
    const early = this.periodS / 10
    if (t < this.due - early) return false
    this.due = Math.max(this.due, t - early) + this.periodS
    return true
  }
}

interface Wanted {
  id: number
  maxHz: number
  gate: Gate
}

const sameKind = (a: ChannelInfo, b: ChannelInfo) => a.type === b.type && a.schema === b.schema && a.schemaEncoding === b.schemaEncoding && a.encoding === b.encoding

export class RecordingSource implements StoreSource {
  private o: RecordingOptions
  private now: () => number
  private opened = false
  private closed = false
  private stopped = false
  private listeners = new Set<() => void>()
  private transport: Transport
  private toldMs = -Infinity

  private wanted = new Map<string, Wanted>()
  private nextId = 1
  /** Per topic: the channel it is listed as, and every channel of the file that is read for it. */
  private topics = new Map<string, { channel: ChannelInfo; ids: number[] }>()
  private topicOf = new Map<number, string>()
  private noted = new Set<string>()

  private startNs = 0n
  private endNs = 0n
  private scanning: number | null = null
  private clock: ClockState = { positionNs: 0n, speed: 1, lastMs: null }
  private playing = false
  private windowS: number
  private note: string | null = null
  /** The note says why playback stopped. */
  private failed = false
  private slow = false
  private mark: { ms: number; ns: bigint } | null = null
  private timer: unknown = null

  /** Messages in time order that wait for their turn. */
  private queue: SourceRecord[] = []
  private queueBytes = 0
  /** Every wanted message up to here is in the queue or was handed on. */
  private reachedNs = 0n
  private nextRead = 1
  /** The read that was asked for and not answered. */
  private pending: number | null = null
  /** A read ahead of the position that has more to give. */
  private more = false
  /** The jump in progress. `parts` is newest first, and null once the window has been read and only waits to be handed on. */
  private jumping: { fromNs: bigint; toNs: bigint; parts: SourceRecord[] | null; bytes: number; sinceMs: number; gates: Map<string, Gate> } | null = null
  private refreshAsked = false
  private pumping = false
  private pumpAgain = false

  constructor(o: RecordingOptions) {
    this.o = o
    this.now = o.now ?? (() => performance.now())
    this.windowS = o.windowS ?? 10
    o.hooks.onIdle(() => this.pump())
    o.hooks.onDecoderStopped(() => {
      this.stopped = true
      this.halt()
      this.changed()
    })
    this.transport = this.build()
  }

  // --- React ------------------------------------------------------------------------------------------------------------------

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getTransport = (): Transport => this.transport

  private build(): Transport {
    // while messages of the time up to the clock still wait, the position is just before the first of them
    const head = this.queue[0]
    const positionNs = !this.jumping && head && head.receiveNs <= this.clock.positionNs ? head.receiveNs - 1n : this.clock.positionNs
    const atEnd = positionNs >= this.endNs
    return {
      startNs: this.startNs,
      endNs: this.endNs,
      positionNs,
      speed: this.clock.speed,
      playing: this.playing,
      ended: this.opened && atEnd && this.scanning === null && !this.playing && !this.jumping,
      seeking: this.jumping !== null,
      waiting: this.playing && atEnd && this.scanning !== null && !this.jumping,
      slow: this.playing && this.slow,
      scanning: this.scanning,
      canPlay: !this.stopped,
      note: this.note,
    }
  }

  /** `now`: also a position that only moved. */
  private changed(now = false): void {
    const old = this.transport
    const next = this.build()
    const moved = old.positionNs !== next.positionNs
    const other = (Object.keys(next) as (keyof Transport)[]).some((k) => k !== 'positionNs' && old[k] !== next[k])
    if (!other && (!moved || (next.playing && !now && this.now() - this.toldMs < PLAYBACK.notifyMs))) return
    this.toldMs = this.now()
    this.transport = next
    for (const l of [...this.listeners]) l()
  }

  // --- the file ---------------------------------------------------------------------------------------------------------------

  /** Every answer of the file worker, from the first one that lists topics on. */
  onReply(reply: TopicReply): void {
    if (this.closed) return
    if (reply.type === 'scanning') this.onFile(reply.channels, reply.startNs, reply.scannedToNs, reply.fraction)
    else if (reply.type === 'opened') this.onFile(reply.channels, reply.startNs, reply.endNs, null)
    else if (reply.type === 'batch' && reply.id === this.pending) this.onBatch(reply.messages, reply.end, reply.reachedNs)
    else if (reply.type === 'failed' && reply.id !== undefined && reply.id === this.pending) this.onFailed(reply.message)
  }

  private onFile(channels: ChannelInfo[], startNs: bigint, endNs: bigint, scanning: number | null): void {
    const first = this.topics.size === 0
    const finished = this.scanning !== null && scanning === null
    // the scan can find an earlier beginning; a recording that was not played yet still starts there
    const untouched = first || (!this.playing && this.clock.positionNs === this.startNs && startNs !== this.startNs)
    this.startNs = startNs
    this.endNs = endNs < startNs ? startNs : endNs
    this.scanning = scanning
    if (untouched) this.clock.positionNs = this.reachedNs = startNs
    const before = this.wantedIds().join()
    this.setChannels(channels, finished)
    if (this.opened) {
      this.o.events.channels(this.list())
      // the scan may have found, later in the file, messages of the time that was already played
      if (finished || untouched || this.wantedIds().join() !== before) this.refresh()
    }
    this.pump()
  }

  /** A topic can be in the file twice. Channels of one type are read as one; of different ones, the one with the most messages is used. */
  private setChannels(channels: ChannelInfo[], again: boolean): void {
    const byTopic = new Map<string, ChannelInfo[]>()
    for (const c of channels) byTopic.set(c.topic, [...(byTopic.get(c.topic) ?? []), c])
    const old = this.topics
    this.topics = new Map()
    this.topicOf.clear()
    for (const [topic, all] of byTopic) {
      const count = (c: ChannelInfo) => all.reduce((n, x) => n + (sameKind(x, c) ? (x.rateHz ?? 0) : 0), 0)
      // while the file is being read the choice stays: the counts still change, and another type would take the plots away
      const kept = again ? undefined : all.find((c) => c.id === old.get(topic)?.channel.id)
      const best = kept ?? all.reduce((a, b) => (count(b) > count(a) ? b : a))
      const joined = all.filter((c) => sameKind(c, best))
      if (joined.length < all.length && !this.noted.has(topic)) {
        this.noted.add(topic)
        this.o.events.note(`${topic} is in this recording with more than one type; ROCO shows ${best.type}, which has the most messages.`)
      }
      const rateHz = count(best) || undefined
      this.topics.set(topic, { channel: { ...best, rateHz }, ids: joined.map((c) => c.id) })
      for (const c of joined) this.topicOf.set(c.id, topic)
    }
  }

  private list(): ChannelInfo[] {
    return [...this.topics.values()].map((t) => t.channel)
  }

  private wantedIds(): number[] {
    return [...this.wanted.keys()].flatMap((topic) => this.topics.get(topic)?.ids ?? [])
  }

  // --- StoreSource ------------------------------------------------------------------------------------------------------------

  open(): void {
    if (this.closed || this.opened) return
    this.opened = true
    this.o.events.channels(this.list())
    this.o.events.state('ready')
    this.refresh()
    this.changed()
  }

  /** For good: another recording gets its own source. */
  close(): void {
    if (this.closed) return
    this.halt()
    this.closed = true
    this.listeners.clear()
    this.o.events.state('idle')
  }

  want(topic: string, maxHz: number = WIRE.defaultHz): void {
    const old = this.wanted.get(topic)
    const hz = clampHz(maxHz)
    if (old?.maxHz === hz) return
    this.wanted.set(topic, { id: old?.id ?? this.nextId++, maxHz: hz, gate: new Gate(hz) })
  }

  unwant(topic: string): void {
    // with fewer topics a read that failed may work
    if (this.wanted.delete(topic) && this.failed) this.refresh()
  }

  subscriptions(): { id: number; topic: string; channelId: number; maxHz: number }[] {
    return [...this.wanted].flatMap(([topic, w]) => {
      const t = this.topics.get(topic)
      return t ? [{ id: w.id, topic, channelId: t.channel.id, maxHz: w.maxHz }] : []
    })
  }

  /** Reads the window at the position again, because something else is shown now. Several calls in one turn read it once. */
  refresh(): void {
    if (this.refreshAsked || !this.opened || this.closed) return
    this.refreshAsked = true
    queueMicrotask(() => {
      if (this.refreshAsked && !this.closed) this.jump(this.build().positionNs)
    })
  }

  // --- transport --------------------------------------------------------------------------------------------------------------

  /** At the end it starts again from the beginning. */
  play(): void {
    if (this.playing || this.stopped || !this.opened || this.closed) return
    const again = this.build().ended
    this.playing = true
    if (this.failed) this.note = null
    this.failed = false
    this.startClock()
    if (again) this.jump(this.startNs)
    this.pump()
  }

  pause(): void {
    if (!this.playing) return
    this.clock.positionNs = this.build().positionNs
    this.playing = false
    this.stopTimer()
    this.changed()
  }

  /** Goes to a time of the recording, and goes on playing if it was. Not while the file is still being read. */
  seek(ns: bigint): void {
    if (!this.opened || this.closed || this.scanning !== null) return
    this.jump(ns)
  }

  setSpeed(speed: number): void {
    if (!SPEEDS.includes(speed) || speed === this.clock.speed) return
    this.clock.speed = speed
    if (this.playing) this.startClock()
    this.changed()
  }

  /** Seconds shown before the position. A longer window than before is read again. */
  setWindow(s: number): void {
    const longer = s > this.windowS
    this.windowS = s
    if (longer) this.refresh()
  }

  // --- how it runs ------------------------------------------------------------------------------------------------------------

  private startClock(): void {
    this.clock.lastMs = null
    this.slow = false
    this.mark = null
    if (this.timer === null) this.tick()
  }

  private tick(): void {
    const set = this.o.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
    this.timer = set(() => {
      this.timer = null
      if (!this.playing || this.closed) return
      this.pump()
      if (this.playing && this.timer === null) this.tick()
    }, PLAYBACK.tickMs)
  }

  private stopTimer(): void {
    if (this.timer !== null) (this.o.clearTimer ?? ((t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer)
    this.timer = null
  }

  /** Playback stops and nothing that was asked for is used any more. */
  private halt(): void {
    this.clock.positionNs = this.build().positionNs
    this.playing = false
    this.stopTimer()
    this.refreshAsked = false
    this.pending = null
    this.more = false
    this.jumping = null
    this.queue = []
    this.queueBytes = 0
    this.reachedNs = this.clock.positionNs
  }

  private jump(ns: bigint): void {
    const toNs = ns < this.startNs ? this.startNs : ns > this.endNs ? this.endNs : ns
    const wasPlaying = this.playing
    this.halt()
    this.clock.positionNs = this.reachedNs = toNs
    this.note = null
    this.failed = false
    if (this.stopped) return this.changed()
    this.playing = wasPlaying
    this.o.hooks.reset()
    const back = toNs - BigInt(Math.round(this.windowS * 1e9))
    const fromNs = back < this.startNs ? this.startNs : back
    const gates = new Map([...this.wanted].map(([topic, w]) => [topic, new Gate(w.maxHz)]))
    this.jumping = { fromNs, toNs, parts: [], bytes: 0, sinceMs: this.now(), gates }
    const channelIds = this.wantedIds()
    if (channelIds.length === 0) this.jumping.parts = null
    else this.read({ fromNs, toNs, channelIds, back: true })
    if (this.playing) this.startClock()
    this.changed(true)
    this.pump()
  }

  private read(what: { fromNs: bigint; toNs: bigint; channelIds: number[]; back?: boolean } | null): void {
    this.pending = this.nextRead++
    this.o.send({ type: 'read', id: this.pending, ...what, maxMessages: PLAYBACK.readMessages, maxBytes: PLAYBACK.readBytes })
  }

  private record(m: WireMessage, topic: string, w: Wanted): SourceRecord {
    const channelId = this.topics.get(topic)?.channel.id ?? m.channelId
    return { subscription: w.id, channelId, receiveNs: m.logNs, payload: m.data }
  }

  private onBatch(messages: WireMessage[], end: boolean, reachedNs: bigint): void {
    this.pending = null
    const j = this.jumping
    for (const m of messages) {
      if (j?.parts) j.bytes += m.data.length
      const topic = this.topicOf.get(m.channelId)
      const w = topic === undefined ? undefined : this.wanted.get(topic)
      if (topic === undefined || !w) continue
      const t = Number(m.logNs - this.startNs) / 1e9
      // backwards the gates start at the newest message, so that one is always kept
      if (j?.parts) {
        if (j.gates.get(topic)?.passes(-t)) j.parts.push(this.record(m, topic, w))
      } else if (w.gate.passes(t)) {
        this.queue.push(this.record(m, topic, w))
        this.queueBytes += m.data.length
      }
    }
    if (j?.parts) {
      const tooMuch = j.bytes >= PLAYBACK.windowBytes
      if (end || tooMuch || this.now() - j.sinceMs >= PLAYBACK.windowMs) this.windowRead(j.parts, end ? null : { reachedNs, tooMuch })
      else this.read(null)
    } else {
      this.reachedNs = reachedNs
      this.more = !end
    }
    this.pump()
  }

  /** `cut`: the read stopped before the window's beginning. */
  private windowRead(parts: SourceRecord[], cut: { reachedNs: bigint; tooMuch: boolean } | null): void {
    const j = this.jumping
    if (!j) return
    j.parts = null
    this.queue = parts.reverse()
    this.queueBytes = parts.reduce((n, r) => n + r.payload.length, 0)
    // playing on thins from the last message of the window
    for (const w of this.wanted.values()) w.gate = new Gate(w.maxHz)
    const last = new Map(this.queue.map((r) => [r.subscription, r.receiveNs]))
    for (const w of this.wanted.values()) {
      const ns = last.get(w.id)
      if (ns !== undefined) w.gate.passes(Number(ns - this.startNs) / 1e9)
    }
    if (cut) {
      const why = cut.tooMuch ? `the ${PLAYBACK.windowBytes / 1024 / 1024} MB before this position are shown` : 'reading more of the time before it takes too long'
      this.note = `The plot starts at ${(Number(cut.reachedNs - this.startNs) / 1e9).toFixed(1)} s: ${why}.`
    }
  }

  private onFailed(message: string): void {
    const parts = this.jumping?.parts
    if (parts?.length) {
      // what was read of the window before the error is good: it is shown, and playback stops there
      this.pending = null
      this.playing = false
      this.stopTimer()
      this.windowRead(parts, null)
    } else {
      this.halt()
      // what the jump held back is given free; there is nothing newer to show
      this.o.hooks.settle()
    }
    this.note = message
    this.failed = true
    this.pump()
  }

  /** Does whatever can be done now. Called at every tick, and whenever the store is free or the file worker answered. */
  private pump(): void {
    if (this.pumping) {
      this.pumpAgain = true
      return
    }
    this.pumping = true
    do {
      this.pumpAgain = false
      this.step()
    } while (this.pumpAgain)
    this.pumping = false
    this.changed()
  }

  private step(): void {
    if (!this.opened || this.closed || this.stopped) return
    const { hooks } = this.o
    if (this.jumping) {
      if (this.jumping.parts) return
      this.release(this.jumping.toNs)
      if (this.queue.length > 0 || !hooks.idle()) return
      this.jumping = null
      hooks.settle()
      this.clock.lastMs = null
    }
    if (!this.playing) return
    this.release(this.clock.positionNs)
    const behind = this.queue.length > 0 && this.queue[0].receiveNs <= this.clock.positionNs
    // while the decoder is busy the clock waits; it catches up after, as far as one step allows
    if (!behind && hooks.idle()) {
      const readTo = this.wantedIds().length ? this.reachedNs : this.endNs
      this.clock = advance(this.clock, this.now(), readTo < this.endNs ? readTo : this.endNs)
      this.release(this.clock.positionNs)
    }
    this.measure()
    this.readAhead()
    if (this.scanning === null && this.build().positionNs >= this.endNs) {
      this.playing = false
      this.stopTimer()
    }
  }

  /** Hands the store the messages up to a time, one bounded batch, if it is free. */
  private release(upToNs: bigint): void {
    if (!this.o.hooks.idle()) return
    const batch: SourceRecord[] = []
    let bytes = 0
    let n = 0
    for (; n < this.queue.length && batch.length < PLAYBACK.batchMessages; n++) {
      const r = this.queue[n]
      if (r.receiveNs > upToNs || (batch.length > 0 && bytes + r.payload.length > PLAYBACK.batchBytes)) break
      this.queueBytes -= r.payload.length
      const topic = this.topicOf.get(r.channelId)
      // a topic that was hidden after its messages were read
      if (topic === undefined || this.wanted.get(topic)?.id !== r.subscription) continue
      batch.push(r)
      bytes += r.payload.length
    }
    this.queue.splice(0, n)
    if (batch.length) this.o.events.records(batch)
  }

  private readAhead(): void {
    if (this.pending !== null) return
    // enough waits already, unless the clock stands at the end of it (a lot of data with one and the same time)
    if (this.queueBytes >= PLAYBACK.aheadBytes && this.clock.positionNs < this.reachedNs) return
    if (this.more) return this.read(null)
    const channelIds = this.wantedIds()
    if (channelIds.length === 0) {
      this.reachedNs = this.clock.positionNs
      return
    }
    const ahead = this.clock.positionNs + PLAYBACK.aheadNs
    const toNs = ahead < this.endNs ? ahead : this.endNs
    if (toNs <= this.reachedNs || (toNs < this.endNs && toNs - this.reachedNs < MIN_AHEAD_NS)) return
    this.read({ fromNs: this.reachedNs + 1n, toNs, channelIds })
  }

  /** Compares the position with the asked speed, once a second. Waiting for a file that is still being read is not slowness. */
  private measure(): void {
    const ms = this.now()
    const ns = this.clock.positionNs
    if (!this.mark || (this.scanning !== null && ns >= this.endNs)) this.mark = { ms, ns }
    const overMs = ms - this.mark.ms
    if (overMs < SLOW_OVER_MS) return
    this.slow = Number(ns - this.mark.ns) / 1e6 < overMs * this.clock.speed * SLOW_BELOW
    this.mark = { ms, ns }
  }
}
