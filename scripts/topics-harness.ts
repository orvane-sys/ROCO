// Entry point that scripts/check-topics.mjs bundles: the workbench's pure modules, plus the CDR writer, which the page itself
// never needs (it only reads) but the checks use to make real message bytes.
import { parse } from '@foxglove/rosmsg'
import { MessageWriter } from '@foxglove/rosmsg2-serialization'
import { McapWriter } from '@mcap/core'
import * as lz4 from 'lz4js'

export * from '../src/topics/types.ts'
export * from '../src/topics/g1Frame.ts'
export * from '../src/topics/messageDecoder.ts'
export * from '../src/topics/messageTree.ts'
export * from '../src/topics/fieldRing.ts'
export * from '../src/topics/fieldIndex.ts'
export * from '../src/topics/series.ts'
export * from '../src/topics/mcapSource.ts'
export * from '../src/topics/wire.ts'
export * from '../src/topics/source.ts'
export * from '../src/topics/pending.ts'
export * from '../src/topics/liveDecoder.ts'
export * from '../src/topics/bridgeV2.ts'
export * from '../src/topics/topicStore.ts'
export * from '../src/topics/recordingClock.ts'
export * from '../src/topics/recordingSource.ts'
export * from '../src/topics/layouts.ts'
export * from '../src/topics/mapping.ts'
export * from '../src/topics/topicPose.ts'
export * from '../src/topics/dataDelay.ts'
export * from '../src/topics/silence.ts'
export * from '../src/utils/ros2Bridge.ts'
export * from '../src/utils/shownAddress.ts'
export * from '../src/utils/loadPart.ts'
export { matchMotorSlots } from '../src/utils/motorMatch.ts'
export { G1_29DOF_PROFILE } from '../src/config/robotRegistry.ts'

/** CDR bytes for one message of a ROS 2 schema (the `.msg` text with its `MSG:` sections). */
export function encode(schema: string, message: unknown): Uint8Array {
  return new MessageWriter(parse(schema, { ros2: true })).writeMessage(message)
}

export interface FixtureOptions {
  /** 'zstd' needs the caller's compressor (Node's own, or the zstd program); 'lz4' uses lz4js's frame writer. */
  compression?: '' | 'zstd' | 'lz4'
  zstd?: (data: Uint8Array) => Uint8Array
  chunks?: boolean
  summary?: boolean
  /** false leaves out the Statistics record only (chunk indexes stay). */
  statistics?: boolean
  /** false leaves out the message indexes of the chunks only. */
  messageIndex?: boolean
  chunkSize?: number
  count?: number
  startNs?: bigint
  stepNs?: bigint
  /** The step message i is stamped with, and the topic (0 to 2) it is on; by default step i, and topic i % 3. */
  at?: (i: number) => number
  topicOf?: (i: number) => number
  /** Bytes added after each message, to make a file large. */
  pad?: (i: number) => Uint8Array
}

export const FIXTURE_SCHEMA = 'float64 x\n'

/** An MCAP file of 3 topics and `count` messages (message i is on topic i % 3, carries x = i, and is `stepNs` after the last). */
export async function makeMcap(o: FixtureOptions = {}): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  let at = 0n
  const writable = {
    position: () => at,
    write: async (b: Uint8Array) => {
      parts.push(b.slice())
      at += BigInt(b.length)
    },
  }
  const summary = o.summary ?? true
  const compression = o.compression ?? ''
  const w = new McapWriter({
    writable,
    useChunks: o.chunks ?? true,
    chunkSize: o.chunkSize ?? 2000,
    useStatistics: o.statistics ?? summary,
    useSummaryOffsets: summary,
    useChunkIndex: summary,
    useMessageIndex: o.messageIndex ?? summary,
    compressChunk:
      compression === ''
        ? undefined
        : (data) => ({
            compression,
            compressedData: compression === 'zstd' ? (o.zstd as (d: Uint8Array) => Uint8Array)(data) : lz4.compress(data),
          }),
  })
  await w.start({ profile: '', library: 'check-topics' })
  const schemaId = await w.registerSchema({ name: 'check/X', encoding: 'ros2msg', data: new TextEncoder().encode(FIXTURE_SCHEMA) })
  const ids: number[] = []
  for (const t of ['/a', '/b', '/c']) ids.push(await w.registerChannel({ topic: t, schemaId, messageEncoding: 'cdr', metadata: new Map() }))
  const t0 = o.startNs ?? 1_700_000_000_000_000_000n
  const step = o.stepNs ?? 10_000_000n
  for (let i = 0; i < (o.count ?? 500); i++) {
    const t = t0 + BigInt(o.at?.(i) ?? i) * step
    const x = encode(FIXTURE_SCHEMA, { x: i })
    const pad = o.pad?.(i)
    const data = pad ? new Uint8Array([...x, ...pad]) : x
    await w.addMessage({ channelId: ids[o.topicOf?.(i) ?? i % 3], sequence: i, logTime: t, publishTime: t, data })
  }
  await w.end()
  const out = new Uint8Array(Number(at))
  let o2 = 0
  for (const p of parts) {
    out.set(p, o2)
    o2 += p.length
  }
  return out
}
