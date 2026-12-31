// The page side of protocol v2 (docs/protocol-v2.md): a second WebSocket to the bridge, on the same address as the G1 socket, that
// lists the bridge's topics and subscribes to the ones the user shows. It is read-only by construction: every message it sends is
// made by encodeClientMessage, which refuses any type outside hello, subscribe, unsubscribe, fetchAsset and replay_control, and
// this file sends only the first three. Against a bridge that does not list protocol 2 in its hello it closes the socket at once, so
// it never holds a client slot or receives a second copy of the G1 stream. While the sample plays it opens no socket at all.
import { G1_CHANNEL, g1Channel, g1ModeMachine, g1TypeKnown } from './g1Frame.ts'
import { DataDelay } from './dataDelay.ts'
import { BridgeSilence } from './silence.ts'
import type { SourceEvents, SourceRecord, SourceState, TopicSource } from './source.ts'
import type { ChannelInfo } from './types.ts'
import { LIMITS } from './types.ts'
import { G1_FRAME_BYTES, PartJoiner, WIRE, WireError, clampHz, errorNote, helloMessage, isBatch, isPart, parseBatch, parsePart, parseServerMessage, subscribeMessages, unsubscribeMessage, type SubscriptionStats } from './wire.ts'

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
  /** When the page asked for it. */
  sinceMs: number
  channelId: number
  maxHz: number
}

/** How often the page looks whether the bridge has gone silent. */
const LOOK_EVERY_MS = 500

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
  private lookTimer: ReturnType<typeof setInterval> | null = null
  private silence = new BridgeSilence(0)
  private delay = new DataDelay()
  private welcomedMs = 0
  /** Why the last connection was given up on, while the page tries again. */
  private lostNote: string | undefined
  private statsBySub = new Map<number, SubscriptionStats & { topic: string }>()
  private g1Frames = 0
  /** The newest G1 frame, and whether it was handed on. A paused replay sends one and no more, so a topic shown later still gets it. */
  private g1Last: { record: SourceRecord; handedOn: boolean } | null = null
  /** The robot type of the listed G1 frame. */
  private g1Mode: number | null = null
  /** When the G1 frame's rate was last worked out, and the frames until then: the bridge gives rates of its topics only. */
  private g1Rate: { atMs: number; frames: number } | null = null
  private readonly joiner = new PartJoiner()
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
    this.lostNote = undefined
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
    if (this.lookTimer) clearInterval(this.lookTimer)
    this.lookTimer = null
    this.delay = new DataDelay()
    this.sentHello = false
    this.welcomed = false
    this.channels.clear()
    this.active.clear()
    this.subByTopic.clear()
    this.statsBySub.clear()
    this.joiner.forget()
    this.nextId = 1
    this.g1Frames = 0
    this.g1Last = this.g1Mode = this.g1Rate = null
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
    this.set(this.attempt === 0 ? 'connecting' : 'reconnecting', this.lostNote)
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
  private lost(gen: number, drop = false, note?: string): void {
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
    if (note || this.attempt === 0) this.lostNote = note
    this.set('reconnecting', this.lostNote)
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
    this.silence.heard(performance.now())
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
        this.watchSilence()
        this.set('ready')
        return
      case 'advertise':
        if (!this.welcomed) return
        this.onAdvertise(m.channels)
        return
      case 'unadvertise':
        for (const id of m.ids) if (id !== WIRE.g1) this.channels.delete(id)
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

  /** The bridge sends `stats` every second, so from the welcome on, silence means a lost connection that the socket has not noticed. */
  private watchSilence(): void {
    const gen = this.generation
    this.welcomedMs = performance.now()
    this.silence = new BridgeSilence(this.welcomedMs)
    if (this.lookTimer) clearInterval(this.lookTimer)
    this.lookTimer = setInterval(() => {
      if (this.silence.silent(performance.now())) this.lost(gen, true, 'Nothing came from it for over 3 s.')
    }, LOOK_EVERY_MS)
  }

  private onAdvertise(list: ChannelInfo[]): void {
    for (const c of list) {
      if (c.id === WIRE.g1 || c.topic === G1_CHANNEL.topic) continue // the page lists the G1 frame itself
      if (this.channels.size >= WIRE.channels && !this.channels.has(c.id)) break
      // listed again, for example with another number of publishers: its rate is known until the next stats
      if (c.rateHz === undefined) c.rateHz = this.channels.get(c.id)?.rateHz
      this.channels.set(c.id, c)
      // a topic that came back may have a new channel id; its subscription is kept by the bridge, so follow it
      const sub = this.subByTopic.get(c.topic)
      const a = sub === undefined ? undefined : this.active.get(sub)
      if (sub !== undefined && a && a.channelId !== c.id) {
        a.channelId = c.id
        this.joiner.forget(sub) // half a message of the old type
      }
    }
    this.o.events.channels(this.list())
    this.subscribeWanted()
  }

  private onStats(rates: Map<number, number>, subs: SubscriptionStats[]): void {
    if (this.g1Mode !== null) {
      const now = { atMs: performance.now(), frames: this.g1Frames }
      if (this.g1Rate && now.atMs > this.g1Rate.atMs) rates.set(WIRE.g1, ((now.frames - this.g1Rate.frames) * 1000) / (now.atMs - this.g1Rate.atMs))
      this.g1Rate = now
    }
    // the bridge measures only what is shown: a rate from before says nothing about now
    for (const c of this.channels.values()) c.rateHz = rates.get(c.id)
    this.statsBySub.clear()
    for (const s of subs) {
      const a = this.active.get(s.id)
      if (a) this.statsBySub.set(s.id, { ...s, topic: a.topic })
    }
    this.o.events.stats(rates, this.statsBySub)
    this.o.events.delay?.(this.delay.read(performance.now()))
  }

  private onBinary(buf: Uint8Array): void {
    if (!this.welcomed) return
    if (isPart(buf)) return this.onPart(buf)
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
    if (batch.oversize.length) this.tooLarge(batch.oversize.length)
    const out: SourceRecord[] = []
    const nowMs = performance.now()
    for (const r of batch.records) {
      if (r.subscription === WIRE.g1) {
        // the G1 monitor has its own socket and stream; this one is for the workbench alone
        this.g1Frames++
        if (r.payload.length !== G1_FRAME_BYTES) {
          if (!this.warnedG1) this.o.events.note('The bridge sent a G1 frame of a size this page does not read.')
          this.warnedG1 = true
          continue
        }
        if (this.g1Frames === 1) this.o.events.g1Frame?.(r.payload.slice())
        this.listG1(g1ModeMachine(r.payload))
        this.delay.came(WIRE.g1, r.receiveNs, nowMs, this.welcomedMs)
        const record = { subscription: WIRE.g1, channelId: WIRE.g1, receiveNs: r.receiveNs, payload: r.payload.slice() }
        const handedOn = this.wanted.has(G1_CHANNEL.topic)
        this.g1Last = { record, handedOn }
        if (handedOn) out.push({ ...record, payload: record.payload.slice() }) // its own copy: the worker takes the buffer away
        continue
      }
      const a = this.active.get(r.subscription)
      if (!a) continue
      this.delay.came(r.subscription, r.receiveNs, nowMs, a.sinceMs)
      // a copy, so that the whole frame's buffer is not held by one record
      out.push({ subscription: r.subscription, channelId: a.channelId, receiveNs: r.receiveNs, payload: r.payload.slice() })
    }
    if (out.length) this.o.events.records(out)
  }

  /** One part of a message over 64 KB. */
  private onPart(buf: Uint8Array): void {
    try {
      const part = parsePart(buf)
      const a = this.active.get(part.subscription)
      if (!a) return // on its way when the page unsubscribed
      const nowMs = performance.now()
      if (part.offset === 0) this.delay.began(part.receiveNs, nowMs)
      const r = this.joiner.add(part)
      if (r) this.delay.came(r.subscription, r.receiveNs, nowMs, a.sinceMs)
      if (r) this.o.events.records([{ ...r, channelId: a.channelId }])
    } catch (e) {
      if (e instanceof WireError && e.code === 'oversize') return this.tooLarge(1)
      if (!this.warnedBatch) this.o.events.note(e instanceof WireError ? e.message : 'The bridge sent a damaged message.')
      this.warnedBatch = true
    }
  }

  private tooLarge(messages: number): void {
    this.oversizeDropped += messages
    if (!this.warnedOversize) this.o.events.note(`The bridge sent a message over ${LIMITS.record / 1024 / 1024} MB, which this page does not take.`)
    this.warnedOversize = true
  }

  /** Lists the G1 frame when the first one comes, and again when its robot type changes, because the joints are then others. */
  private listG1(modeMachine: number): void {
    if (modeMachine === this.g1Mode) return
    this.g1Mode = modeMachine
    this.channels.set(WIRE.g1, g1Channel(modeMachine))
    this.o.events.channels(this.list())
    if (!g1TypeKnown(modeMachine)) this.o.events.note(`This page does not know the robot type in the G1 frame (mode_machine ${modeMachine}), so its joints are listed as motor_0 to motor_34.`)
  }

  /** Something new is shown: hand on the newest G1 frame if nobody has seen it. The other topics cannot be read again. */
  refresh(): void {
    const last = this.g1Last
    if (!last || last.handedOn || !this.wanted.has(G1_CHANNEL.topic)) return
    last.handedOn = true
    this.o.events.records([{ ...last.record, payload: last.record.payload.slice() }])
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
    if (topic === G1_CHANNEL.topic && this.g1Last) this.g1Last.handedOn = false
    this.dropSubscription(topic)
  }

  private dropSubscription(topic: string): void {
    const sub = this.subByTopic.get(topic)
    if (sub === undefined) return
    this.subByTopic.delete(topic)
    this.active.delete(sub)
    this.statsBySub.delete(sub)
    this.joiner.forget(sub)
    this.delay.forget(sub)
    if (this.welcomed) this.send(unsubscribeMessage([sub]))
  }

  /** Subscribes every wanted topic that the bridge lists and that is not subscribed yet. The G1 frame comes without being asked for. */
  private subscribeWanted(): void {
    if (!this.welcomed) return
    const byTopic = new Map<string, ChannelInfo>()
    for (const c of this.channels.values()) byTopic.set(c.topic, c)
    const entries = []
    for (const [topic, maxHz] of this.wanted) {
      const c = byTopic.get(topic)
      if (!c || c.id === WIRE.g1 || this.subByTopic.has(topic) || this.active.size >= WIRE.subscriptions) continue
      const id = this.nextId++
      this.active.set(id, { topic, sinceMs: performance.now(), channelId: c.id, maxHz })
      this.subByTopic.set(topic, id)
      entries.push({ id, channel: c.id, maxHz })
    }
    for (const text of subscribeMessages(entries)) this.send(text)
  }

  /** The subscription ids of the topics being received, for the worker to map messages to topics. */
  subscriptions(): { id: number; topic: string; channelId: number; maxHz: number }[] {
    const list = [...this.active].map(([id, { topic, channelId, maxHz }]) => ({ id, topic, channelId, maxHz }))
    const g1Hz = this.wanted.get(G1_CHANNEL.topic)
    if (g1Hz !== undefined && this.g1Mode !== null) list.push({ id: WIRE.g1, topic: G1_CHANNEL.topic, channelId: WIRE.g1, maxHz: g1Hz })
    return list
  }
}
