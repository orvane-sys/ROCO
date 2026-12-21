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
}

export const MCAP_LIMITS: McapLimits = {
  file: 2 * 1024 ** 3,
  chunk: 64 * 1024 * 1024,
  record: 16 * 1024 * 1024,
  channels: 10_000,
  chunkIndexes: 1_000_000,
  buffered: 80 * 1024 * 1024,
  timeIndex: 1_000_000,
}

export type McapErrorCode = 'magic' | 'size' | 'truncated' | 'chunk-too-large' | 'record-too-large' | 'channels' | 'chunks' | 'compression' | 'corrupt'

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
  /** The messages from `fromNs` on, in log-time order for an indexed file and in file order for a scanned one. */
  messages(fromNs?: bigint): AsyncGenerator<McapMessage>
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
  yielder?: ReturnType<typeof makeYielder>
}

const TEXT_SCHEMAS = new Set(['ros2msg', 'ros1msg', 'ros2idl', 'omgidl', 'jsonschema'])
const SLICE = 1024 * 1024
const GROUP = 256

function plain(e: unknown): McapError {
  if (e instanceof McapError) return e
  const m = (e instanceof Error ? e.message : String(e)).replace(/\s*\[library=[^\]]*\]/, '')
  const compression = /Unsupported compression (.*)$/.exec(m)
  if (compression) return new McapError('compression', `This recording is compressed with "${compression[1]}", which ROCO does not read (it reads zstd and lz4).`)
  if (/CRC/i.test(m)) return new McapError('corrupt', 'A chunk of this recording does not match its checksum: the file is damaged, or a chunk lies about its size.')
  return new McapError('corrupt', `This recording is damaged or not valid MCAP, so it could not be read (${m}).`)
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
  if (readable.size > limits.file) throw new McapError('size', `This recording is ${(readable.size / 1024 ** 3).toFixed(1)} GB; ROCO reads files up to ${(limits.file / 1024 ** 3).toFixed(0)} GB.`)
  const head = await readable.read(0, 8)
  if (head.length < 8 || !hasMcapPrefix(new DataView(head.buffer, head.byteOffset, head.byteLength))) throw new McapError('magic', 'This file is not an MCAP recording: it does not start with the MCAP signature.')
  const decompressHandlers = handlers(limits)
  const bounded = {
    size: async () => BigInt(readable.size),
    read: async (offset: bigint, size: bigint) => {
      if (offset < 0n || size < 0n || offset + size > BigInt(readable.size)) throw new McapError('truncated', 'The recording refers to bytes beyond its end: the file is cut short or damaged.')
      if (size > BigInt(limits.chunk) * 2n) throw new McapError('chunk-too-large', 'The recording asks for a single block larger than ROCO reads.')
      return readable.read(Number(offset), Number(size))
    },
  }
  let reader: McapIndexedReader | null = null
  try {
    reader = await McapIndexedReader.Initialize({ readable: bounded, decompressHandlers })
  } catch {
    reader = null // no summary, or a damaged footer: the scan below reads what is there
  }
  // A summary with no chunk index (a file written without one, or with unchunked messages) would read as empty, and one with no
  // Statistics record would report no messages: scan either instead.
  if (reader && reader.chunkIndexes.length > 0 && reader.statistics) return openIndexed(reader, limits, readable.size)
  return openScanned(readable, limits, decompressHandlers, y, options.onProgress)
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
    async *messages(fromNs?: bigint) {
      try {
        for await (const m of reader.readMessages({ startTime: fromNs, validateCrcs: true })) {
          if (m.data.length > limits.record) throw new McapError('record-too-large', 'A message in this recording is larger than ROCO reads (16 MB).')
          yield { channelId: m.channelId, logNs: m.logTime, publishNs: m.publishTime, data: m.data }
        }
      } catch (e) {
        throw plain(e)
      }
    },
  }
}

interface Entry {
  offset: number
  startNs: bigint
  endNs: bigint
  count: number
  group: boolean
}

async function openScanned(readable: McapReadable, limits: McapLimits, decompressHandlers: McapTypes.DecompressHandlers, y: ReturnType<typeof makeYielder>, onProgress?: (f: number) => void): Promise<McapFile> {
  const schemas = new Map<number, McapTypes.TypedMcapRecords['Schema']>()
  const channels = new Map<number, McapTypes.TypedMcapRecords['Channel']>()
  const counts = new Map<number, bigint>()
  const entries: Entry[] = []
  let startNs: bigint | null = null
  let endNs = 0n
  let total = 0n
  let warning: string | undefined
  try {
    const reader = new McapStreamReader({ includeChunks: true, decompressHandlers, validateCrcs: true })
    let fed = 0
    let pos = 0
    let open: Entry | null = null
    let n = 0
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
          open = null
          if (entries.length < limits.timeIndex) entries.push({ offset: pos, startNs: rec.messageStartTime, endNs: rec.messageEndTime, count: 0, group: false })
        } else if (rec.type === 'Message') {
          if (rec.data.length > limits.record) throw new McapError('record-too-large', 'A message in this recording is larger than ROCO reads (16 MB).')
          if (startNs === null || rec.logTime < startNs) startNs = rec.logTime
          if (rec.logTime > endNs) endNs = rec.logTime
          total++
          counts.set(rec.channelId, (counts.get(rec.channelId) ?? 0n) + 1n)
          if (topLevel) {
            if (!open || open.count >= GROUP) {
              open = { offset: pos, startNs: rec.logTime, endNs: rec.logTime, count: 0, group: true }
              if (entries.length < limits.timeIndex) entries.push(open)
            }
            open.count++
            if (rec.logTime > open.endNs) open.endNs = rec.logTime
          }
        } else if (topLevel) open = null
        if (topLevel) pos = after
        if (++n % 256 === 0) await y.tick()
      }
      // what is left unread after every complete record is one record still arriving; a length that never completes is cut off here
      if (reader.bytesRemaining() > limits.buffered) throw new McapError('record-too-large', 'A record in this recording is larger than ROCO reads.')
      onProgress?.(fed / readable.size)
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
  const span = (startNs === null ? 0n : endNs - startNs)
  const infos = describe(channels.values(), schemas, counts, span)
  const prelude = (): Uint8Array => {
    const b = new McapRecordBuilder()
    for (const s of schemas.values()) b.writeSchema(s)
    for (const c of channels.values()) b.writeChannel(c)
    return b.buffer
  }
  return {
    channels: infos,
    startNs: startNs ?? 0n,
    endNs: startNs === null ? 0n : endNs,
    messageCount: total,
    indexed: false,
    warning,
    async *messages(fromNs?: bigint) {
      // the first place in the file that can hold a message at or after fromNs
      const from = fromNs ?? 0n
      const at = fromNs === undefined || entries.length === 0 ? undefined : entries.find((e) => e.endNs >= from) ?? entries[entries.length - 1]
      const offset = at?.offset ?? 0
      try {
        const reader = new McapStreamReader({ noMagicPrefix: offset > 0, decompressHandlers, validateCrcs: true })
        if (offset > 0) reader.append(prelude())
        let fed = offset
        while (fed < readable.size) {
          const slice = await readable.read(fed, Math.min(SLICE, readable.size - fed))
          if (slice.length === 0) break
          reader.append(slice)
          fed += slice.length
          for (let rec = reader.nextRecord(); rec; rec = reader.nextRecord()) {
            if (rec.type !== 'Message' || rec.logTime < from) continue
            yield { channelId: rec.channelId, logNs: rec.logTime, publishNs: rec.publishTime, data: rec.data }
          }
          // what is left unread after every complete record is one record still arriving; a length that never completes is cut off here
          if (reader.bytesRemaining() > limits.buffered) throw new McapError('record-too-large', 'A record in this recording is larger than ROCO reads.')
        }
      } catch (e) {
        if (warning === undefined) throw plain(e)
      }
    },
  }
}
