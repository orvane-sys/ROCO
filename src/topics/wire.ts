// The page's side of protocol v2 (docs/protocol-v2.md), as pure functions: read what the bridge sends, and build what the page
// may send. Nothing here opens a socket. Everything the bridge sends is checked before it is used, because the bridge may be
// any program that speaks the protocol, and a lying length or an oversized list must end in a typed error, not in memory use.
import type { ChannelInfo } from './types.ts'
import { LIMITS } from './types.ts'

/** The only messages the page may send (protocol-v2 §7). There is no publish, no service call, no parameter set and no goal. */
export const CLIENT_TYPES = ['hello', 'subscribe', 'unsubscribe', 'fetchAsset', 'replay_control'] as const
export type ClientType = (typeof CLIENT_TYPES)[number]

export const WIRE = {
  /** A page → bridge message; a larger one closes the socket with 1009 (protocol-v2 §1). */
  clientMessage: 4096,
  /** Subscriptions at once (protocol-v2 §6). */
  subscriptions: 64,
  /** Channels taken from one `advertise`, and kept in all. A bridge listing more is cut, not trusted. */
  channels: 10_000,
  /** Text fields of an advertised channel. */
  topicText: 512,
  typeText: 256,
  /** A bridge text message. The schema text is the largest part, and LIMITS.schemaText caps it. */
  serverText: 64 * 1024 * 1024,
  maxHz: 1000,
  minHz: 0.1,
  defaultHz: 50,
  /** A larger message comes in parts of this size (protocol-v2 §4). */
  partBytes: 64 * 1024,
  /** The G1 frame travels on this subscription id, and is not an ordinary channel. */
  g1: 0,
}

/** The G1 frame's length and the place of its tick (u32), as in unitreeBinaryCodec.ts (LOW_STATE_BYTE_LENGTH, OFFSET_TICK); check-topics-live compares them with that file. */
export const G1_FRAME_BYTES = 2092
export const G1_TICK_OFFSET = 12

export type WireErrorCode = 'forbidden-type' | 'too-long' | 'bad-batch' | 'bad-part' | 'oversize' | 'bad-message'

export class WireError extends Error {
  code: WireErrorCode
  constructor(code: WireErrorCode, message: string) {
    super(message)
    this.name = 'WireError'
    this.code = code
  }
}

const allowed = new Set<string>(CLIENT_TYPES)

/**
 * The text of a message to the bridge. This is the one place a client message is made, and it refuses any `type` outside the five,
 * so the page cannot be made to publish by a mistake elsewhere. Also refuses one the bridge would close the socket for.
 */
export function encodeClientMessage(message: { type: string } & Record<string, unknown>): string {
  if (typeof message.type !== 'string' || !allowed.has(message.type)) throw new WireError('forbidden-type', `The page may not send a "${String(message.type)}" message.`)
  const text = JSON.stringify(message)
  if (new TextEncoder().encode(text).length > WIRE.clientMessage) throw new WireError('too-long', 'A message to the bridge is over 4096 bytes.')
  return text
}

export const helloMessage = (): string => encodeClientMessage({ type: 'hello', protocol: 2 })
export const unsubscribeMessage = (ids: number[]): string => encodeClientMessage({ type: 'unsubscribe', ids })

export interface SubscribeEntry {
  id: number
  channel: number
  maxHz: number
}

/** `maxHz` is held to the protocol's 0.1–1000 range, so the page never asks for a rate the bridge answers with an error. */
export const clampHz = (hz: number): number => (Number.isFinite(hz) ? Math.min(WIRE.maxHz, Math.max(WIRE.minHz, hz)) : WIRE.defaultHz)

/** One `subscribe` message, or more when the entries would not fit in 4096 bytes. */
export function subscribeMessages(entries: SubscribeEntry[]): string[] {
  const out: string[] = []
  let part: SubscribeEntry[] = []
  const make = (list: SubscribeEntry[]): string => encodeClientMessage({ type: 'subscribe', subscriptions: list.map((e) => ({ id: e.id, channel: e.channel, maxHz: clampHz(e.maxHz) })) })
  for (const e of entries) {
    const next = [...part, e]
    try {
      make(next)
      part = next
    } catch (err) {
      if (!(err instanceof WireError) || err.code !== 'too-long' || part.length === 0) throw err
      out.push(make(part))
      part = [e]
    }
  }
  if (part.length) out.push(make(part))
  return out
}

// --- binary: the RCB2 batch --------------------------------------------------------------------------------------------------

export interface BatchRecord {
  /** 0 is the G1 frame. */
  subscription: number
  /** Receive time on the bridge, ns since the Unix epoch. */
  receiveNs: bigint
  payload: Uint8Array
}

export interface Batch {
  records: BatchRecord[]
  /** Records over 16 MB, left out. The sizes are not needed; the count goes on the subscription. */
  oversize: { subscription: number }[]
}

const HEAD = 8
const RECORD_HEAD = 16

/** True for a frame that starts with the batch tag. A v2 page never has to guess by length (protocol-v2 §2). */
export function isBatch(buf: Uint8Array): boolean {
  return buf.length >= HEAD && buf[0] === 0x52 && buf[1] === 0x43 && buf[2] === 0x42 && buf[3] === 0x32
}

/**
 * Reads one `RCB2` batch. Each payload is a view on `buf`, not a copy. A record count or length that does not fit the bytes that
 * came is an error, so a lying header cannot make the page allocate or loop. A record over 16 MB (that fits the bytes) is skipped
 * and listed, not kept.
 */
export function parseBatch(buf: Uint8Array): Batch {
  if (!isBatch(buf)) throw new WireError('bad-batch', 'Not a batch of messages.')
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const count = view.getUint32(4, true)
  // a record is at least its 16-byte header, so the count cannot be more than the bytes allow
  if (count > Math.floor((buf.length - HEAD) / RECORD_HEAD)) throw new WireError('bad-batch', 'A batch says it holds more records than it has bytes for.')
  const records: BatchRecord[] = []
  const oversize: { subscription: number }[] = []
  let at = HEAD
  for (let i = 0; i < count; i++) {
    if (at + RECORD_HEAD > buf.length) throw new WireError('bad-batch', 'A batch ends inside a record header.')
    const length = view.getUint32(at, true)
    const subscription = view.getUint32(at + 4, true)
    const receiveNs = view.getBigUint64(at + 8, true)
    at += RECORD_HEAD
    if (length > buf.length - at) throw new WireError('bad-batch', 'A batch record is longer than the bytes that came.')
    if (length > LIMITS.record) oversize.push({ subscription })
    else records.push({ subscription, receiveNs, payload: buf.subarray(at, at + length) })
    at += length
  }
  if (at !== buf.length) throw new WireError('bad-batch', 'A batch has bytes after its last record.')
  return { records, oversize }
}

// --- binary: the RCP2 part ---------------------------------------------------------------------------------------------------

export interface Part {
  subscription: number
  receiveNs: bigint
  /** Bytes of the whole message. */
  whole: number
  offset: number
  bytes: Uint8Array
}

const PART_HEAD = 24

/** True for a frame that starts with the tag of a part. */
export function isPart(buf: Uint8Array): boolean {
  return buf.length >= PART_HEAD && buf[0] === 0x52 && buf[1] === 0x43 && buf[2] === 0x50 && buf[3] === 0x32
}

/**
 * Reads one `RCP2` part. Every part but the last holds exactly 64 KB, so its place and the whole length fix its size; any other size
 * is an error. The bytes are a view on `buf`.
 */
export function parsePart(buf: Uint8Array): Part {
  if (!isPart(buf)) throw new WireError('bad-part', 'Not a part of a message.')
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const whole = view.getUint32(16, true)
  const offset = view.getUint32(20, true)
  const bytes = buf.subarray(PART_HEAD)
  if (offset >= whole || offset % WIRE.partBytes !== 0 || bytes.length !== Math.min(WIRE.partBytes, whole - offset)) throw new WireError('bad-part', 'A part of a large message has the wrong length.')
  return { subscription: view.getUint32(4, true), receiveNs: view.getBigUint64(8, true), whole, offset, bytes }
}

/**
 * Joins the parts of one large message at a time (protocol-v2 §4). It holds only bytes that came: the whole message is made when its
 * last part is there, so a bridge that says "16 MB" again and again costs nothing.
 */
export class PartJoiner {
  private now: { subscription: number; receiveNs: bigint; whole: number; got: number; bytes: Uint8Array[] } | null = null

  /** The message this part completes, or null. Throws for one that does not follow the part before it; the message is then given up. */
  add(p: Part): BatchRecord | null {
    if (p.offset === 0) {
      this.now = null
      if (p.whole > LIMITS.record) throw new WireError('oversize', 'A message is over 16 MB.')
      this.now = { subscription: p.subscription, receiveNs: p.receiveNs, whole: p.whole, got: 0, bytes: [] }
    } else if (p.whole > LIMITS.record) return null // its first part was refused
    const m = this.now
    if (!m || m.subscription !== p.subscription || m.receiveNs !== p.receiveNs || m.whole !== p.whole || m.got !== p.offset) {
      this.now = null
      throw new WireError('bad-part', 'A part of a large message is missing.')
    }
    m.bytes.push(p.bytes)
    m.got += p.bytes.length
    if (m.got < m.whole) return null
    this.now = null
    const payload = new Uint8Array(m.whole)
    let at = 0
    for (const b of m.bytes) {
      payload.set(b, at)
      at += b.length
    }
    return { subscription: m.subscription, receiveNs: m.receiveNs, payload }
  }

  /** Gives up the unfinished message, or only one of this subscription. */
  forget(subscription?: number): void {
    if (subscription === undefined || this.now?.subscription === subscription) this.now = null
  }
}

// --- text: what the bridge sends ----------------------------------------------------------------------------------------------

export interface SubscriptionStats {
  id: number
  forwarded: number
  droppedByRate: number
  /** Replaced by a newer one while the topic waited for its share of the byte cap. */
  droppedByBytes: number
  /** Replaced by a newer one while the link was busy. */
  droppedByLag: number
  oversize: number
}

export type ServerMessage =
  | { kind: 'hello'; protocols: number[] }
  | { kind: 'welcome'; protocol: number; limits: Record<string, number> }
  | { kind: 'advertise'; channels: ChannelInfo[] }
  | { kind: 'unadvertise'; ids: number[] }
  | { kind: 'stats'; rates: Map<number, number>; subscriptions: SubscriptionStats[] }
  | { kind: 'error'; code: string; message: string }
  /** A v1 message (`aux`, `fsm`, `replay`, `timeline`) or one this page does not know. The topics view ignores it. */
  | { kind: 'other' }

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffffff
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
/** Text from the bridge, cut to a length, with control characters (which would break a one-line note) taken out. */
const text = (v: unknown, max: number): string => {
  if (typeof v !== 'string') return ''
  let out = ''
  for (const ch of v.slice(0, max)) {
    const c = ch.charCodeAt(0)
    out += c < 9 || (c > 10 && c < 32) || c === 127 ? ' ' : ch
  }
  return out
}

function channelOf(v: unknown): ChannelInfo | null {
  if (!isObject(v) || !isId(v.id) || typeof v.topic !== 'string' || v.topic.length === 0) return null
  const schema = typeof v.schema === 'string' ? v.schema : ''
  // a schema over the limit is kept out of the channel, not cut: half a definition would only fail later, in a worse way
  if (schema.length > LIMITS.schemaText) return null
  const info: ChannelInfo = {
    id: v.id,
    topic: text(v.topic, WIRE.topicText),
    type: text(v.type, WIRE.typeText),
    schema,
    schemaEncoding: text(v.schemaEncoding, 32),
    encoding: text(v.encoding, 32),
  }
  if (typeof v.rateHz === 'number' && Number.isFinite(v.rateHz) && v.rateHz >= 0) info.rateHz = v.rateHz
  if (isId(v.publishers)) info.publishers = v.publishers
  if (typeof v.schemaError === 'string' && v.schemaError) info.schemaError = text(v.schemaError, 300)
  return info
}

/**
 * Reads one text message from the bridge. A message that is not JSON, or that has the wrong shape, is `null` (the caller notes it
 * and carries on). Lists are cut to what the protocol allows. A channel that is not valid is left out, not guessed at.
 */
export function parseServerMessage(raw: string): ServerMessage | null {
  if (raw.length > WIRE.serverText) return null
  let m: unknown
  try {
    m = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isObject(m) || typeof m.type !== 'string') return null
  switch (m.type) {
    case 'hello':
      return { kind: 'hello', protocols: Array.isArray(m.protocols) ? m.protocols.filter((p): p is number => typeof p === 'number').slice(0, 16) : [] }
    case 'welcome': {
      const limits: Record<string, number> = {}
      if (isObject(m.limits)) for (const [k, v] of Object.entries(m.limits).slice(0, 32)) if (typeof v === 'number' && Number.isFinite(v)) Object.defineProperty(limits, text(k, 64), { value: v, enumerable: true, writable: true, configurable: true })
      return { kind: 'welcome', protocol: typeof m.protocol === 'number' ? m.protocol : 0, limits }
    }
    case 'advertise': {
      if (!Array.isArray(m.channels)) return null
      const channels: ChannelInfo[] = []
      for (const c of m.channels.slice(0, WIRE.channels)) {
        const info = channelOf(c)
        if (info) channels.push(info)
      }
      return { kind: 'advertise', channels }
    }
    case 'unadvertise':
      return { kind: 'unadvertise', ids: Array.isArray(m.ids) ? m.ids.filter(isId).slice(0, WIRE.channels) : [] }
    case 'stats': {
      const rates = new Map<number, number>()
      if (Array.isArray(m.channels)) for (const c of m.channels.slice(0, WIRE.channels)) if (isObject(c) && isId(c.id)) rates.set(c.id, count(c.rateHz))
      const subscriptions: SubscriptionStats[] = []
      if (Array.isArray(m.subscriptions))
        for (const s of m.subscriptions.slice(0, WIRE.subscriptions + 1)) if (isObject(s) && isId(s.id)) subscriptions.push({ id: s.id, forwarded: count(s.forwarded), droppedByRate: count(s.droppedByRate), droppedByBytes: count(s.droppedByBytes), droppedByLag: count(s.droppedByLag), oversize: count(s.oversize) })
      return { kind: 'stats', rates, subscriptions }
    }
    case 'error':
      return { kind: 'error', code: text(m.code, 64), message: text(m.message, 300) }
    default:
      return { kind: 'other' }
  }
}

/** What the page tells the user for each error code of protocol-v2 §6. One line, in plain words, shown as a note. */
export function errorNote(code: string, message: string): string {
  switch (code) {
    case 'unknown_channel':
      return 'The bridge no longer has that topic.'
    case 'duplicate_subscription':
      return 'The bridge says that subscription already exists.'
    case 'too_many_subscriptions':
      return 'Too many topics are shown at once (the bridge allows 64). Stop showing one first.'
    case 'rate_limit':
      return 'The bridge cannot send that many messages a second to this page. Lower the rate and try again.'
    case 'unsupported_protocol':
      return 'This bridge does not speak the version of the protocol this page asked for.'
    case 'unknown_type':
    case 'bad_request':
      return 'The bridge did not understand a request from this page.'
    default:
      return message ? `The bridge reported: ${message}` : 'The bridge reported an error.'
  }
}
