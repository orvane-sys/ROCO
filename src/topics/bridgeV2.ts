// The page side of protocol v2 (docs/protocol-v2.md): a second WebSocket to the bridge, on the same address as the G1 socket, that
// lists the bridge's topics and subscribes to the ones the user shows. It is read-only by construction: every message it sends is
// made by encodeClientMessage, which refuses any type outside hello, subscribe, unsubscribe, fetchAsset and replay_control, and
// this file sends only the first three. Against a bridge that does not list protocol 2 in its hello it closes the socket at once, so
// it never holds a client slot or receives a second copy of the G1 stream. While the sample plays it opens no socket at all.
import type { SourceEvents, SourceRecord, SourceState, TopicSource } from './source.ts'
import type { ChannelInfo } from './types.ts'
import { LIMITS } from './types.ts'
import { G1_FRAME_BYTES, WIRE, WireError, clampHz, errorNote, helloMessage, parseBatch, parseServerMessage, subscribeMessages, unsubscribeMessage, isBatch, type SubscriptionStats } from './wire.ts'

/** The part of a WebSocket this file uses, so a check can stand in for the network. */
export interface WebSocketLike {
  binaryType: string
  onopen: ((e: unknown) => void) | null
  onmessage: ((e: { data: unknown }) => void) | null
  onclose: ((e: unknown) => void) | null
  onerror: ((e: unknown) => void) | null
  send(data: string): void
  close(code?: number): void
}

export interface BridgeV2Options {
  url: string
  events: SourceEvents
  createSocket?: (url: string) => WebSocketLike
  /** Asked before every connect. False while the sample plays: no socket is opened then. */
  allowed?: () => boolean
  /** Waits between reconnects, in ms; the last one repeats. */
  backoffMs?: number[]
  /** How long to wait for the bridge's first message. */
  helloTimeoutMs?: number
}

/**
 * Whether the topics view may open a socket. While the sample recording plays (`?demo=1`, or a hosted build without `?ws=`, the same
 * rule as telemetryStream) there is no bridge to talk to, and the CSP's open `ws:` would otherwise let a hosted page try one.
 * `sampleNow` (the live answer of the telemetry service, when the caller has it) can only deny: the address rule above is read as well, so
 * this guard still holds if the surface's own check is lost, and a page that started as the sample does not open a socket by itself later.
 */
export function bridgeSocketAllowed(o: { search: string; hosted: boolean; sampleNow?: boolean }): boolean {
  if (o.sampleNow) return false
  const p = new URLSearchParams(o.search)
  const ws = p.get('ws')
  let wsOk = false
  if (ws) {
    try {
      const u = new URL(ws)
      wsOk = u.protocol === 'ws:' || u.protocol === 'wss:'
    } catch {
      wsOk = false
    }
  }
  return !(p.get('demo') === '1' || (o.hosted && !wsOk))
}

interface Active {
  topic: string
  channelId: number
  maxHz: number
}

export class BridgeV2Source implements TopicSource {
  private readonly o: BridgeV2Options
  private socket: WebSocketLike | null = null
  private generation = 0
  private state: SourceState = 'idle'
  private closedByUs = true
  private sentHello = false
  private welcomed = false
  private channels = new Map<number, ChannelInfo>()
  private wanted = new Map<string, number>()
  private active = new Map<number, Active>()
  private subByTopic = new Map<string, number>()
  private nextId = 1
  private attempt = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private helloTimer: ReturnType<typeof setTimeout> | null = null
  private statsBySub = new Map<number, SubscriptionStats & { topic: string }>()
  private g1Frames = 0
  private warnedBatch = false
  private warnedOversize = false
  private warnedText = false
  private warnedG1 = false
  /** Records over 16 MB that a bridge sent although the protocol forbids it, dropped here. */
  oversizeDropped = 0
  /** Frames on subscription id 0 after the first of this connection. */
  get g1Ignored(): number {
    return Math.max(0, this.g1Frames - 1)
  }

  constructor(options: BridgeV2Options) {
    this.o = options
  }

  /** The topic list as it is now. */
  list(): ChannelInfo[] {
    return [...this.channels.values()]
  }

  private set(state: SourceState, note?: string): void {
    this.state = state
    this.o.events.state(state, note)
  }

  open(): void {
    if (this.socket || this.timer) return
    this.closedByUs = false
    this.attempt = 0
    this.connect()
  }

  close(): void {
    this.closedByUs = true
    this.generation++
    if (this.timer) clearTimeout(this.timer)
    if (this.helloTimer) clearTimeout(this.helloTimer)
    this.timer = this.helloTimer = null
    const s = this.socket
    this.socket = null
    if (s) {
      s.onopen = s.onmessage = s.onclose = s.onerror = null
      try {
        s.close(1000)
      } catch {
        // already closed
      }
    }
    this.resetSession()
    this.set('idle')
  }

  private resetSession(): void {
    this.sentHello = false
    this.welcomed = false
    this.channels.clear()
    this.active.clear()
    this.subByTopic.clear()
    this.statsBySub.clear()
    this.nextId = 1
    this.g1Frames = 0
    this.o.events.channels([])
  }

  private connect(): void {
    this.timer = null
    if (this.o.allowed && !this.o.allowed()) {
      this.set('idle')
      return
    }
    let url: URL
    try {
      url = new URL(this.o.url)
    } catch {
      this.set('unsupported', 'The bridge address is not valid.')
      return
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      this.set('unsupported', 'The bridge address must start with ws:// or wss://.')
      return
    }
    this.resetSession()
    this.set(this.attempt === 0 ? 'connecting' : 'reconnecting')
    const gen = ++this.generation
    const make = this.o.createSocket ?? ((u: string) => new WebSocket(u) as unknown as WebSocketLike)
    let socket: WebSocketLike
    try {
      socket = make(this.o.url)
    } catch {
      this.lost(gen)
      return
    }
    socket.binaryType = 'arraybuffer'
    this.socket = socket
    socket.onmessage = (e) => gen === this.generation && this.onData(e.data)
    socket.onclose = () => this.lost(gen)
    socket.onerror = () => undefined
    // a bridge speaks first (its hello), so silence for this long is not a bridge this page can use
    this.helloTimer = setTimeout(() => this.lost(gen, true), this.o.helloTimeoutMs ?? 5000)
  }

  /** The socket ended, or was given up on. */
  private lost(gen: number, drop = false): void {
    if (gen !== this.generation || this.closedByUs) return
    if (this.helloTimer) clearTimeout(this.helloTimer)
    this.helloTimer = null
    const s = this.socket
    this.socket = null
    if (s) {
      s.onopen = s.onmessage = s.onclose = s.onerror = null
      if (drop) {
        try {
          s.close(1000)
        } catch {
          // already closed
        }
      }
    }
    if (this.state === 'unsupported') return
    // what the bridge listed belongs to the connection that ended
    this.resetSession()
    this.set('reconnecting')
    const waits = this.o.backoffMs ?? [500, 1000, 2000, 5000]
    const wait = waits[Math.min(this.attempt, waits.length - 1)]
    this.attempt++
    this.timer = setTimeout(() => this.connect(), wait)
  }

  /** The one place text goes to the bridge. Everything passed in was made by wire.ts, which refuses any type but the allowed ones. */
  private send(text: string): void {
    this.socket?.send(text)
  }

  private unsupported(note: string): void {
    this.set('unsupported', note)
    const s = this.socket
    this.socket = null
    this.generation++
    if (this.helloTimer) clearTimeout(this.helloTimer)
    this.helloTimer = null
    if (s) {
      s.onopen = s.onmessage = s.onclose = s.onerror = null
      try {
        s.close(1000)
      } catch {
        // already closed
      }
    }
  }

  private onData(data: unknown): void {
    if (typeof data === 'string') this.onText(data)
    else if (data instanceof ArrayBuffer) this.onBinary(new Uint8Array(data))
    else if (ArrayBuffer.isView(data)) this.onBinary(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
  }

  private onText(raw: string): void {
    const m = parseServerMessage(raw)
    if (!m) {
      if (!this.warnedText) this.o.events.note('The bridge sent a message this page could not read.')
      this.warnedText = true
      return
    }
    // the bridge's first message is its hello; nothing else is acted on before the handshake is done
    if (!this.sentHello) {
      if (m.kind !== 'hello') return
      if (this.helloTimer) clearTimeout(this.helloTimer)
      this.helloTimer = null
      if (!m.protocols.includes(2)) return this.unsupported('This bridge does not offer the topic view yet (it speaks protocol 1 only), so the page left its second connection.')
      this.sentHello = true
      this.send(helloMessage())
      // the same wait again for the welcome: a bridge that lists protocol 2 and then says nothing must not hold this connection (and one of its client slots) for ever
      const gen = this.generation
      this.helloTimer = setTimeout(() => this.lost(gen, true), this.o.helloTimeoutMs ?? 5000)
      return
    }
    switch (m.kind) {
      case 'welcome':
        if (m.protocol !== 2) return this.unsupported('The bridge answered with a protocol version this page does not read.')
        if (this.helloTimer) clearTimeout(this.helloTimer)
        this.helloTimer = null
        this.welcomed = true
        this.attempt = 0
        this.set('ready')
        return
      case 'advertise':
        if (!this.welcomed) return
        this.onAdvertise(m.channels)
        return
      case 'unadvertise':
        for (const id of m.ids) this.channels.delete(id)
        this.o.events.channels(this.list())
        return
      case 'stats':
        this.onStats(m.rates, m.subscriptions)
        return
      case 'error':
        // refused at the handshake: this bridge will not speak protocol 2 to this page, so stop asking
        if (!this.welcomed && m.code === 'unsupported_protocol') return this.unsupported(errorNote(m.code, m.message))
        this.o.events.note(errorNote(m.code, m.message))
        return
      default:
        // hello again, or a v1 message (aux, fsm, replay, timeline): not for this view
        return
    }
  }

  private onAdvertise(list: ChannelInfo[]): void {
    for (const c of list) {
      if (this.channels.size >= WIRE.channels && !this.channels.has(c.id)) break
      this.channels.set(c.id, c)
      // a topic that came back may have a new channel id; its subscription is kept by the bridge, so follow it
      const sub = this.subByTopic.get(c.topic)
      const a = sub === undefined ? undefined : this.active.get(sub)
      if (a) a.channelId = c.id
    }
    this.o.events.channels(this.list())
    this.subscribeWanted()
  }

  private onStats(rates: Map<number, number>, subs: SubscriptionStats[]): void {
    for (const [id, hz] of rates) {
      const c = this.channels.get(id)
      if (c) c.rateHz = hz
    }
    this.statsBySub.clear()
    for (const s of subs) {
      const a = this.active.get(s.id)
      if (a) this.statsBySub.set(s.id, { ...s, topic: a.topic })
    }
    this.o.events.stats(rates, this.statsBySub)
  }

  private onBinary(buf: Uint8Array): void {
    if (!this.welcomed) return
    if (!isBatch(buf)) {
      if (!this.warnedBatch) this.o.events.note('The bridge sent data this page does not read.')
      this.warnedBatch = true
      return
    }
    let batch
    try {
      batch = parseBatch(buf)
    } catch (e) {
      if (!this.warnedBatch) this.o.events.note(e instanceof WireError ? e.message : 'The bridge sent a damaged batch.')
      this.warnedBatch = true
      return
    }
    if (batch.oversize.length) {
      this.oversizeDropped += batch.oversize.length
      if (!this.warnedOversize) this.o.events.note(`The bridge sent a message over ${LIMITS.record / 1024 / 1024} MB, which this page does not take.`)
      this.warnedOversize = true
    }
    const out: SourceRecord[] = []
    for (const r of batch.records) {
      if (r.subscription === WIRE.g1) {
        // the G1 frame keeps its own socket and its own stream; this view only notes that it is there
        this.g1Frames++
        if (r.payload.length !== G1_FRAME_BYTES) {
          if (!this.warnedG1) this.o.events.note('The bridge sent a G1 frame of a size this page does not read.')
          this.warnedG1 = true
        } else if (this.g1Frames === 1) this.o.events.g1Frame?.(r.payload.slice())
        continue
      }
      const a = this.active.get(r.subscription)
      if (!a) continue
      // a copy, so that the whole frame's buffer is not held by one record
      out.push({ subscription: r.subscription, channelId: a.channelId, receiveNs: r.receiveNs, payload: r.payload.slice() })
    }
    if (out.length) this.o.events.records(out)
  }

  // --- what the page wants to see -------------------------------------------------------------------------------------------

  want(topic: string, maxHz: number = WIRE.defaultHz): void {
    const hz = clampHz(maxHz)
    if (!this.wanted.has(topic) && this.wanted.size >= WIRE.subscriptions) {
      this.o.events.note('At most 64 topics can be shown at once.')
      return
    }
    this.wanted.set(topic, hz)
    const sub = this.subByTopic.get(topic)
    const a = sub === undefined ? undefined : this.active.get(sub)
    if (sub !== undefined && a && a.maxHz !== hz) {
      // a new rate is a new subscription
      this.dropSubscription(topic)
    }
    this.subscribeWanted()
  }

  unwant(topic: string): void {
    this.wanted.delete(topic)
    this.dropSubscription(topic)
  }

  private dropSubscription(topic: string): void {
    const sub = this.subByTopic.get(topic)
    if (sub === undefined) return
    this.subByTopic.delete(topic)
    this.active.delete(sub)
    this.statsBySub.delete(sub)
    if (this.welcomed) this.send(unsubscribeMessage([sub]))
  }

  /** Subscribes every wanted topic that the bridge lists and that is not subscribed yet. */
  private subscribeWanted(): void {
    if (!this.welcomed) return
    const byTopic = new Map<string, ChannelInfo>()
    for (const c of this.channels.values()) byTopic.set(c.topic, c)
    const entries = []
    for (const [topic, maxHz] of this.wanted) {
      const c = byTopic.get(topic)
      if (!c || this.subByTopic.has(topic) || this.active.size >= WIRE.subscriptions) continue
      const id = this.nextId++
      this.active.set(id, { topic, channelId: c.id, maxHz })
      this.subByTopic.set(topic, id)
      entries.push({ id, channel: c.id, maxHz })
    }
    for (const text of subscribeMessages(entries)) this.send(text)
  }

  /** The subscription ids of the topics being received, for the worker to map messages to topics. */
  subscriptions(): { id: number; topic: string; channelId: number; maxHz: number }[] {
    return [...this.active].map(([id, a]) => ({ id, ...a }))
  }
}
