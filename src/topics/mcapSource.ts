import { McapIndexedReader, McapRecordBuilder, McapStreamReader, hasMcapPrefix } from '@mcap/core'
import type { McapTypes } from '@mcap/core'
import { decompress as zstdDecompress } from 'fzstd'
import * as lz4 from 'lz4js'
import type { ChannelInfo } from './types.ts'

/** Limits for reading a recording. Each is tested with a lowered value in scripts/check-topics.mjs. */
export interface McapLimits {
  /** The file. It is read in slices, never whole. */
  file: number
  /** One chunk after decompression. Checked before anything is allocated. */
  chunk: number
  /** One message. */
  record: number
  channels: number
  chunkIndexes: number
  /** Bytes the stream reader may hold waiting for one record to finish. */
  buffered: number
  /** Entries of the time index built for a file with no summary. */
  timeIndex: number
  /** Unpacked chunks that a read must hold at once because their times overlap. Checked before the read starts. */
  overlap: number
}

export const MCAP_LIMITS: McapLimits = {
  file: 2 * 1024 ** 3,
  chunk: 64 * 1024 * 1024,
  record: 16 * 1024 * 1024,
  channels: 10_000,
  chunkIndexes: 1_000_000,
  buffered: 80 * 1024 * 1024,
  timeIndex: 1_000_000,
  overlap: 256 * 1024 * 1024,
}

export type McapErrorCode = 'magic' | 'size' | 'truncated' | 'chunk-too-large' | 'record-too-large' | 'channels' | 'chunks' | 'compression' | 'corrupt' | 'overlap'

/** A recording ROCO cannot read, in words the page can show. */
export class McapError extends Error {
  code: McapErrorCode
  constructor(code: McapErrorCode, message: string) {
    super(message)
    this.name = 'McapError'
    this.code = code
  }
}

/** Where the bytes come from: a Blob in the page, or a Uint8Array in a check. Reads are bounded by the file size. */
export interface McapReadable {
  size: number
  read(offset: number, length: number): Promise<Uint8Array>
}

export const blobReadable = (blob: Blob): McapReadable => ({
  size: blob.size,
  read: async (offset, length) => new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer()),
})

export const bytesReadable = (bytes: Uint8Array): McapReadable => ({
  size: bytes.length,
  read: async (offset, length) => bytes.slice(offset, offset + length),
})

export interface McapMessage {
  channelId: number
  logNs: bigint
  publishNs: bigint
  data: Uint8Array
}

/** What to read, besides where to start. */
export interface ReadOptions {
  /** The last time to read, included. */
  toNs?: bigint
  /** Only these channels; leaving it out reads all. */
  channelIds?: Iterable<number>
  /** Newest first: exactly the forward order, reversed. */
  back?: boolean
  /** Looked at between parts of the file: true ends the read. */
  stop?: () => boolean
}

export interface McapFile {
  channels: ChannelInfo[]
  /** Log time of the first and last message, in nanoseconds. Equal when the file has no messages. */
  startNs: bigint
  endNs: bigint
  messageCount: bigint
  /** True when the file has its own summary (a fast open and exact seek); false when ROCO scanned it once. */
  indexed: boolean
  /** Set when the file ends in the middle of a record or its summary is damaged; what could be read is still shown. */
  warning?: string
  /** The messages from `fromNs` on, in log-time order. */
  messages(fromNs?: bigint, options?: ReadOptions): AsyncGenerator<McapMessage>
}

/** Lets a long loop give the event loop a turn about every 8 ms, so progress and playback stay live. */
export function makeYielder(budgetMs = 8, now: () => number = () => performance.now(), pause: () => Promise<void> = () => new Promise((r) => setTimeout(r, 0))) {
  let t0 = now()
  return {
    yields: 0,
    async tick(): Promise<void> {
      if (now() - t0 < budgetMs) return
      await pause()
      this.yields++
      t0 = now()
    },
  }
}

export interface OpenOptions {
  limits?: Partial<McapLimits>
  /** 0 to 1 while a file with no summary is scanned. */
  onProgress?: (fraction: number) => void
  /**
   * What a file with no summary holds so far, about four times a second while it is scanned. It can be read at once, up to its `endNs`; a read
   * started later reaches as far as the scan has come by then.
   */
  onPartial?: (file: McapFile, fraction: number) => void
  yielder?: ReturnType<typeof makeYielder>
}

const TEXT_SCHEMAS = new Set(['ros2msg', 'ros1msg', 'ros2idl', 'omgidl', 'jsonschema'])
const SLICE = 1024 * 1024
const GROUP = 256
const PARTIAL_EVERY_MS = 250
const LAST_NS = 2n ** 64n - 1n

function plain(e: unknown): McapError {
  if (e instanceof McapError) return e
  const m = (e instanceof Error ? e.message : String(e)).replace(/\s*\[library=[^\]]*\]/, '')
  const compression = /Unsupported compression (.*)$/.exec(m)
  if (compression) return new McapError('compression', `This recording is compressed with "${compression[1]}", which ROCO does not read (it reads zstd and lz4).`)
  if (/CRC/i.test(m)) return new McapError('corrupt', 'A chunk of this recording does not match its checksum: the file is damaged, or a chunk lies about its size.')
  return new McapError('corrupt', `This recording is damaged or not valid MCAP, so it could not be read (${m}).`)
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/**
 * Keeps the chunks unpacked last. Playback reads a recording in short slices, and one chunk can span many of them: without this, each slice
 * would unpack it again. A chunk is recognised by its packed bytes. It holds at most `limits.chunk` bytes, or one chunk.
 */
export function remembering(limits: McapLimits, h: McapTypes.DecompressHandlers): McapTypes.DecompressHandlers {
  let kept: { packed: Uint8Array; size: bigint; data: Uint8Array }[] = []
  const wrap = (unpack: (buf: Uint8Array, size: bigint) => Uint8Array) => (packed: Uint8Array, size: bigint) => {
    const hit = kept.find((k) => k.size === size && sameBytes(k.packed, packed))
    const entry = hit ?? { packed, size, data: unpack(packed, size) }
    kept = [entry, ...kept.filter((k) => k !== hit)]
    let bytes = 0
    kept = kept.filter((k, i) => (bytes += k.packed.length + k.data.length) <= limits.chunk || i === 0)
    return entry.data
  }
  return Object.fromEntries(Object.entries(h).map(([name, unpack]) => [name, wrap(unpack)]))
}

/** What a chunk takes while it is read. The unpacked size is only a claim of the file; the bytes it has in the file are certain. */
const held = (unpacked: bigint, inFile: bigint): number => Number(unpacked > inFile ? unpacked : inFile)

/** Refuses a read whose chunks overlap in time so much that holding them all would take more than the limit. */
function checkOverlap(limits: McapLimits, spans: { startNs: bigint; endNs: bigint; size: number }[], hint: string): void {
  // chunks that only touch count as overlapping: both can be open for that moment
  const edges = spans.flatMap((s) => [
    { ns: s.startNs, size: s.size },
    { ns: s.endNs, size: -s.size },
  ])
  edges.sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : b.size - a.size))
  let now = 0
  let peak = 0
  for (const e of edges) peak = Math.max(peak, (now += e.size))
  if (peak <= limits.overlap) return
  const mb = (n: number) => (n / 1048576).toFixed(0)
  throw new McapError('overlap', `The chunks of this recording overlap too much to play it (${mb(peak)} MB at once; ROCO reads up to ${mb(limits.overlap)} MB).${hint}`)
}

function handlers(limits: McapLimits): McapTypes.DecompressHandlers {
  const sized = (size: bigint): number => {
    if (size > BigInt(limits.chunk)) throw new McapError('chunk-too-large', `A chunk of this recording would be ${(Number(size) / 1048576).toFixed(0)} MB once unpacked; ROCO reads chunks up to ${(limits.chunk / 1048576).toFixed(0)} MB.`)
    return Number(size)
  }
  // Both libraries write into a buffer of the size the chunk declares and stop at its end, so a chunk that lies about its
  // size cannot grow memory; the chunk's own checksum (validateCrcs) then fails and the file is refused.
  return {
    zstd: (buf, size) => zstdDecompress(buf, new Uint8Array(sized(size))),
    lz4: (buf, size) => lz4.decompress(buf, sized(size)),
  }
}

function describe(channels: Iterable<McapTypes.TypedMcapRecords['Channel']>, schemas: ReadonlyMap<number, McapTypes.TypedMcapRecords['Schema']>, counts: Map<number, bigint> | null, spanNs: bigint): ChannelInfo[] {
  const text = new TextDecoder()
  const out: ChannelInfo[] = []
  for (const c of channels) {
    const s = schemas.get(c.schemaId)
    const seconds = Number(spanNs) / 1e9
    const n = counts?.get(c.id)
    out.push({
      id: c.id,
      topic: c.topic,
      type: s?.name ?? '',
      schema: s && TEXT_SCHEMAS.has(s.encoding) ? text.decode(s.data) : '',
      schemaEncoding: s?.encoding ?? '',
      encoding: c.messageEncoding,
      rateHz: n !== undefined && seconds > 0 ? Number(n) / seconds : undefined,
    })
  }
  return out
}

/** Opens a recording. Uses the file's own summary when it has one, otherwise reads it once to find channels and chunks. */
export async function openMcap(readable: McapReadable, options: OpenOptions = {}): Promise<McapFile> {
  const limits: McapLimits = { ...MCAP_LIMITS, ...options.limits }
  const y = options.yielder ?? makeYielder()
  if (readable.size > limits.file) throw new McapError('size', `This recording is ${(readable.size / 1024 ** 3).toFixed(2)} GB; ROCO reads files up to ${(limits.file / 1024 ** 3).toFixed(0)} GB. Cut it into shorter recordings, for example with the MCAP tool: mcap filter long.mcap --start <time> --end <time> -o part.mcap`)
  const head = await readable.read(0, 8)
  if (head.length < 8 || !hasMcapPrefix(new DataView(head.buffer, head.byteOffset, head.byteLength))) throw new McapError('magic', 'This file is not an MCAP recording: it does not start with the MCAP signature.')
  const decompressHandlers = handlers(limits)
  /** What each chunk unpacks to, as the index says, by its place in the file. The overlap limit counts with it, so no chunk may be larger. */
  const claimed = new Map<bigint, bigint>()
  const bounded = {
    size: async () => BigInt(readable.size),
    read: async (offset: bigint, size: bigint) => {
      if (offset < 0n || size < 0n || offset + size > BigInt(readable.size)) throw new McapError('truncated', 'The recording refers to bytes beyond its end: the file is cut short or damaged.')
      if (size > BigInt(limits.chunk) * 2n) throw new McapError('chunk-too-large', 'The recording asks for a single block larger than ROCO reads.')
      const bytes = await readable.read(Number(offset), Number(size))
      const most = claimed.get(offset)
      // in a chunk record its own unpacked size comes after the opcode, the length and two times; one over the limit is refused when it is unpacked
      const own = most !== undefined && bytes.length >= 33 ? new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(25, true) : 0n
      if (most !== undefined && own > most && own <= BigInt(limits.chunk)) throw new McapError('corrupt', 'A chunk of this recording is larger than the recording\'s index says: the file is damaged.')
      return bytes
    },
  }
  let reader: McapIndexedReader | null = null
  try {
    reader = await McapIndexedReader.Initialize({ readable: bounded, decompressHandlers: remembering(limits, decompressHandlers) })
  } catch {
    reader = null // no summary, or a damaged footer: the scan below reads what is there
  }
  // A summary with no chunk index (a file written without one, or with unchunked messages) would read as empty, one whose chunks have no
  // message index would too, and one with no Statistics record would report no messages: scan these instead.
  if (reader && reader.chunkIndexes.length > 0 && reader.statistics && reader.chunkIndexes.every((c) => c.messageIndexLength > 0n)) {
    for (const c of reader.chunkIndexes) claimed.set(c.chunkStartOffset, c.uncompressedSize)
    return openIndexed(reader, limits, readable.size)
  }
  return openScanned(readable, limits, decompressHandlers, y, options)
}

function openIndexed(reader: McapIndexedReader, limits: McapLimits, fileSize: number): McapFile {
  if (reader.channelsById.size > limits.channels) throw new McapError('channels', `This recording has ${reader.channelsById.size} topics; ROCO reads up to ${limits.channels}.`)
  if (reader.chunkIndexes.length > limits.chunkIndexes) throw new McapError('chunks', `This recording has ${reader.chunkIndexes.length} chunks; ROCO reads up to ${limits.chunkIndexes}.`)
  // readMessages loads the message indexes of every chunk it reads at once: a summary that claims huge ones must not be believed.
  let indexBytes = 0n
  for (const c of reader.chunkIndexes) {
    indexBytes += c.messageIndexLength
    if (c.messageIndexLength > BigInt(limits.chunk) || indexBytes > BigInt(fileSize)) throw new McapError('chunks', 'This recording\'s summary describes message indexes larger than the file itself: it is damaged.')
  }
  let start = reader.statistics?.messageStartTime
  let end = reader.statistics?.messageEndTime
  if (start === undefined || end === undefined) {
    for (const c of reader.chunkIndexes) {
      if (start === undefined || c.messageStartTime < start) start = c.messageStartTime
      if (end === undefined || c.messageEndTime > end) end = c.messageEndTime
    }
  }
  const startNs = start ?? 0n
  const endNs = end ?? startNs
  const counts = reader.statistics?.channelMessageCounts ?? null
  return {
    channels: describe(reader.channelsById.values(), reader.schemasById, counts, endNs - startNs),
    startNs,
    endNs,
    messageCount: reader.statistics?.messageCount ?? 0n,
    indexed: true,
    async *messages(fromNs = 0n, { toNs = LAST_NS, channelIds, back = false, stop } = {}) {
      if (fromNs > toNs) return
      const wanted = channelIds && new Set(channelIds)
      const spans = reader.chunkIndexes
        .filter((c) => c.messageStartTime <= toNs && c.messageEndTime >= fromNs && (!wanted || [...c.messageIndexOffsets.keys()].some((id) => wanted.has(id))))
        .map((c) => ({ startNs: c.messageStartTime, endNs: c.messageEndTime, size: held(c.uncompressedSize, c.chunkLength) }))
      checkOverlap(limits, spans, wanted && wanted.size > 1 ? ' Showing fewer topics may help.' : '')
      // the library filters by topic name, and two channels can share one
      const topics = wanted && [...wanted].flatMap((id) => reader.channelsById.get(id)?.topic ?? [])
      try {
        for await (const m of reader.readMessages({ startingAt: fromNs, endingAt: toNs, topics, reverse: back, validateCrcs: true })) {
          if (stop?.()) return
          if (wanted && !wanted.has(m.channelId)) continue
          if (m.data.length > limits.record) throw new McapError('record-too-large', 'A message in this recording is larger than ROCO reads (16 MB).')
          yield { channelId: m.channelId, logNs: m.logTime, publishNs: m.publishTime, data: m.data }
        }
      } catch (e) {
        throw plain(e)
      }
    },
  }
}

/** A place in a scanned file: one chunk, or up to 256 messages (about 1 MB) in a row that are in none. Its times are those of its messages. */
interface Entry {
  offset: number
  /** Where it ends in the file. */
  end: number
  startNs: bigint
  endNs: bigint
  count: number
  /** Bytes once unpacked. */
  size: number
}

async function openScanned(readable: McapReadable, limits: McapLimits, decompressHandlers: McapTypes.DecompressHandlers, y: ReturnType<typeof makeYielder>, { onProgress, onPartial }: OpenOptions): Promise<McapFile> {
  const schemas = new Map<number, McapTypes.TypedMcapRecords['Schema']>()
  const channels = new Map<number, McapTypes.TypedMcapRecords['Channel']>()
  const counts = new Map<number, bigint>()
  const entries: Entry[] = []
  let startNs: bigint | null = null
  let endNs = 0n
  let total = 0n
  let warning: string | undefined
  /** While the scan runs: every message up to this time has been found, as far as the file is in time order. Null once it is done. */
  let scannedToNs: bigint | null = -1n
  const snapshot = (last: bigint): McapFile => ({
    channels: describe(channels.values(), schemas, counts, startNs === null ? 0n : endNs - startNs),
    startNs: startNs ?? 0n,
    endNs: startNs === null ? 0n : last,
    messageCount: total,
    indexed: false,
    warning,
    messages,
  })

  const readHandlers = remembering(limits, decompressHandlers)
  const prelude = (): Uint8Array => {
    const b = new McapRecordBuilder()
    for (const s of schemas.values()) b.writeSchema(s)
    for (const c of channels.values()) b.writeChannel(c)
    return b.buffer
  }

  type Held = { m: McapMessage; at: number; n: number }
  async function readEntry(e: Entry, take: (m: McapMessage) => boolean, stop?: () => boolean): Promise<Held[]> {
    const out: Held[] = []
    try {
      const reader = new McapStreamReader({ noMagicPrefix: true, decompressHandlers: readHandlers, validateCrcs: true })
      reader.append(prelude())
      reader.append(await readable.read(e.offset, e.end - e.offset))
      let n = 0
      for (let rec = reader.nextRecord(); rec; rec = reader.nextRecord()) {
        if (rec.type === 'Message') {
          const m = { channelId: rec.channelId, logNs: rec.logTime, publishNs: rec.publishTime, data: rec.data }
          if (take(m)) out.push({ m, at: e.offset, n })
        }
        if (++n % 256 === 0) {
          await y.tick()
          if (stop?.()) break
        }
      }
    } catch (err) {
      // the scan stopped here too, and the file's warning says so: what came before the damage is still good
      if (warning === undefined || e !== entries[entries.length - 1]) throw plain(err)
    }
    return out
  }

  /** The entries can lie in the file in any order of time and overlap, so a message is held until no entry left to read can come before it. */
  async function* messages(fromNs = 0n, { toNs = LAST_NS, channelIds, back = false, stop }: ReadOptions = {}): AsyncGenerator<McapMessage> {
    const to = scannedToNs !== null && scannedToNs < toNs ? scannedToNs : toNs
    const wanted = channelIds && new Set(channelIds)
    const todo = entries.filter((e) => e.count > 0 && e.startNs <= to && e.endNs >= fromNs)
    checkOverlap(limits, todo, '')
    const sign = back ? -1 : 1
    const byTime = (a: bigint, b: bigint) => (a < b ? -sign : a > b ? sign : 0)
    todo.sort((a, b) => (back ? byTime(a.endNs, b.endNs) : byTime(a.startNs, b.startNs)))
    let held: Held[] = []
    for (let i = 0; i < todo.length; i++) {
      if (stop?.()) return
      for (const h of await readEntry(todo[i], (m) => m.logNs >= fromNs && m.logNs <= to && (!wanted || wanted.has(m.channelId)), stop)) held.push(h)
      held.sort((a, b) => byTime(a.m.logNs, b.m.logNs) || sign * (a.at - b.at || a.n - b.n))
      const next = todo[i + 1]
      const ready = next ? held.findIndex((h) => (back ? h.m.logNs <= next.endNs : h.m.logNs >= next.startNs)) : -1
      const out = ready < 0 ? held : held.slice(0, ready)
      held = ready < 0 ? [] : held.slice(ready)
      for (const h of out) {
        if (stop?.()) return
        yield h.m
      }
    }
  }

  try {
    const reader = new McapStreamReader({ includeChunks: true, decompressHandlers, validateCrcs: true })
    let fed = 0
    let pos = 0
    let last: Entry | null = null
    let group: Entry | null = null
    let n = 0
    let partialAt = -Infinity
    const add = (e: Entry): Entry => {
      const full = entries.length >= limits.timeIndex ? entries[entries.length - 1] : null
      if (!full) {
        entries.push(e)
        return e
      }
      // no room for more: the last entry takes in the rest of the file
      full.end = e.end
      full.size += e.size
      return full
    }
    while (fed < readable.size) {
      const slice = await readable.read(fed, Math.min(SLICE, readable.size - fed))
      if (slice.length === 0) break
      reader.append(slice)
      fed += slice.length
      for (let rec = reader.nextRecord(); rec; rec = reader.nextRecord()) {
        const after = fed - reader.bytesRemaining()
        const topLevel = after !== pos
        if (rec.type === 'Schema') schemas.set(rec.id, rec)
        else if (rec.type === 'Channel') {
          channels.set(rec.id, rec)
          if (channels.size > limits.channels) throw new McapError('channels', `This recording has more than ${limits.channels} topics; ROCO reads up to ${limits.channels}.`)
        } else if (rec.type === 'Chunk') {
          last = add({ offset: pos, end: after, startNs: 0n, endNs: 0n, count: 0, size: held(rec.uncompressedSize, BigInt(after - pos)) })
        } else if (rec.type === 'Message') {
          if (rec.data.length > limits.record) throw new McapError('record-too-large', 'A message in this recording is larger than ROCO reads (16 MB).')
          if (startNs === null || rec.logTime < startNs) startNs = rec.logTime
          if (rec.logTime > endNs) endNs = rec.logTime
          total++
          counts.set(rec.channelId, (counts.get(rec.channelId) ?? 0n) + 1n)
          if (topLevel) {
            if (!group || group.count >= GROUP || group.size >= SLICE) last = group = add({ offset: pos, end: after, startNs: 0n, endNs: 0n, count: 0, size: 0 })
            group.end = after
            group.size += after - pos
          }
          if (last) {
            if (last.count === 0 || rec.logTime < last.startNs) last.startNs = rec.logTime
            if (last.count === 0 || rec.logTime > last.endNs) last.endNs = rec.logTime
            last.count++
          }
        }
        if (topLevel && rec.type !== 'Message') group = null
        if (topLevel) pos = after
        if (++n % 256 === 0) await y.tick()
      }
      // what is left unread after every complete record is one record still arriving; a length that never completes is cut off here
      if (reader.bytesRemaining() > limits.buffered) throw new McapError('record-too-large', 'A record in this recording is larger than ROCO reads.')
      // more messages of the newest time may follow, so that time itself is not promised yet
      scannedToNs = endNs - 1n
      onProgress?.(fed / readable.size)
      if (onPartial && startNs !== null && fed < readable.size && performance.now() - partialAt >= PARTIAL_EVERY_MS) {
        partialAt = performance.now()
        onPartial(snapshot(scannedToNs), fed / readable.size)
      }
      await y.tick()
    }
    if (!reader.done() && reader.bytesRemaining() > 0) warning = 'The file ends in the middle of a record, so the last part of the recording is missing. What could be read is shown.'
    else if (!reader.done()) warning = 'The file has no end marker (it may still be recording). What could be read is shown.'
  } catch (e) {
    if (!(e instanceof McapError) && channels.size > 0 && total > 0n && !/CRC|ompression/i.test(String((e as Error)?.message))) {
      warning = `The recording could not be read past this point (${(e as Error).message}). What came before is shown.`
    } else throw plain(e)
  }
  if (channels.size === 0) throw new McapError('truncated', 'This recording has no topics: it is empty, or cut off before its first message.')
  scannedToNs = null
  return snapshot(endNs)
}
