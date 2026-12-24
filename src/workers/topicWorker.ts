// Reads a recording (.mcap) off the page's main thread: it opens the file, finds its topics, and hands the page batches of raw
// messages from a time on. The page decodes only what it is showing. Nothing here talks to the network, and nothing is sent to a
// robot. Two branches: a recording (.mcap) it reads, and a live bridge whose messages the page hands over to be decoded.
import { LiveDecoder, type LiveRecord, type LiveResult, type PlotField } from '../topics/liveDecoder'
import { McapError, blobReadable, makeYielder, openMcap, type McapFile, type McapMessage } from '../topics/mcapSource'
import type { ChannelInfo } from '../topics/types'

export type TopicRequest =
  | { type: 'open'; file: Blob }
  /**
   * `fromNs` starts a new read of `fromNs..toNs`, both included, and ends any older one without an answer; leaving it out continues the read
   * in progress. `back` reads newest first, `channelIds` only those channels.
   */
  | { type: 'read'; id: number; fromNs?: bigint; toNs?: bigint; channelIds?: number[]; back?: boolean; maxMessages: number; maxBytes: number }
  | { type: 'close' }
  /** The live branch: the topic list, what is shown, and the messages to decode. */
  | { type: 'live-channels'; channels: ChannelInfo[] }
  | { type: 'live-inspect'; ids: number[] }
  | { type: 'live-plot'; channelId: number; fields: PlotField[] }
  /** The channel whose joints move the 3D model, or null for none. */
  | { type: 'live-joints'; channelId: number | null }
  /** `epoch` goes up at every reset. The answers carry it, so the page can tell an answer from before a reset. */
  | { type: 'live-records'; epoch: number; records: LiveRecord[] }
  /** Forget the messages decoded so far: a recording jumped to another time. */
  | { type: 'live-reset'; epoch: number }
  /** Send what is decoded now, even when it is nothing. The answer has `settled`. */
  | { type: 'live-flush'; epoch: number }

export interface WireMessage {
  channelId: number
  logNs: bigint
  data: Uint8Array
}

export type TopicReply =
  | { type: 'progress'; fraction: number }
  /** A file without a summary, while it is being read: it can already be played from its start up to `scannedToNs`. */
  | { type: 'scanning'; channels: ChannelInfo[]; startNs: bigint; scannedToNs: bigint; fraction: number }
  | { type: 'opened'; channels: ChannelInfo[]; startNs: bigint; endNs: bigint; messageCount: bigint; indexed: boolean; warning?: string }
  /** `id` names the read that failed; an open that failed has none. */
  | { type: 'failed'; code: string; message: string; id?: number }
  /**
   * `reachedNs`: every message of this read up to that time (back: down to it) has been sent. At the `end` it is `toNs`, or less when the file
   * has not been scanned that far yet.
   */
  | { type: 'batch'; id: number; messages: WireMessage[]; end: boolean; reachedNs: bigint }
  /** The worker took the live messages: the page may send the next ones. */
  | { type: 'live-ack'; epoch: number }
  /** A live batch the worker could not decode. It was still acknowledged, so the page goes on. */
  | { type: 'live-failed'; message: string }
  /** `settled`: the answer to a `live-flush`. Only that one can have a null result (nothing new was decoded). */
  | { type: 'live-result'; epoch: number; result: LiveResult | null; settled: boolean }

const scope = self as unknown as { postMessage(m: TopicReply, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<TopicRequest>) => void) | null }

/** While a file is scanned this is what it holds so far; then the whole file. */
let file: McapFile | null = null
let scanning = false
let cursor: { messages: AsyncGenerator<McapMessage>; back: boolean; endNs: bigint } | null = null
/** The read reached its end: a continue-read (no `fromNs`) then answers the end again instead of starting over. */
let ended: bigint | null = null
/** The read failed: a continue-read then fails the same way instead of starting over. */
let broken: { error: unknown } | null = null
/** Goes up as soon as a new read is asked for, so the read in progress sees that it is no longer wanted. */
let newest = 0
/** Opens, closes, and the reads: each runs one at a time. A read may run beside an open once `readable` is settled. */
let busy: Promise<unknown> = Promise.resolve()
let reads: Promise<unknown> = Promise.resolve()
let readable: Promise<unknown> = Promise.resolve()

function fail(e: unknown, id?: number): void {
  const at = id === undefined ? {} : { id }
  if (e instanceof McapError) scope.postMessage({ type: 'failed', code: e.code, message: e.message, ...at })
  else scope.postMessage({ type: 'failed', code: 'corrupt', message: 'This recording could not be read.', ...at })
}

async function open(blob: Blob, ready: () => void): Promise<void> {
  try {
    file = null
    cursor = null
    ended = null
    broken = null
    scanning = true
    const f = await openMcap(blobReadable(blob), {
      onProgress: (fraction) => scope.postMessage({ type: 'progress', fraction }),
      onPartial: (part, fraction) => {
        file = part
        ready()
        scope.postMessage({ type: 'scanning', channels: part.channels, startNs: part.startNs, scannedToNs: part.endNs, fraction })
      },
    })
    file = f
    scanning = false
    scope.postMessage({ type: 'opened', channels: f.channels, startNs: f.startNs, endNs: f.endNs, messageCount: f.messageCount, indexed: f.indexed, warning: f.warning })
  } catch (e) {
    file = null
    fail(e)
  }
  ready()
}

type ReadRequest = Extract<TopicRequest, { type: 'read' }>

async function read(r: ReadRequest, turn: number): Promise<void> {
  const old = () => turn !== newest
  try {
    if (old()) return
    if (!file) throw new McapError('corrupt', 'No recording is open.')
    if (r.fromNs === undefined && ended !== null) {
      scope.postMessage({ type: 'batch', id: r.id, messages: [], end: true, reachedNs: ended })
      return
    }
    if (r.fromNs === undefined && broken) throw broken.error
    if (r.fromNs !== undefined || !cursor) {
      await cursor?.messages.return(undefined)
      ended = null
      broken = null
      const { fromNs = file.startNs, back = false } = r
      let toNs = r.toNs ?? file.endNs
      if (scanning && toNs > file.endNs) toNs = file.endNs
      cursor = { messages: file.messages(fromNs, { toNs, channelIds: r.channelIds, back, stop: old }), back, endNs: back ? fromNs : toNs }
    }
    const gen = cursor
    const messages: WireMessage[] = []
    let bytes = 0
    let end = false
    const y = makeYielder()
    while (messages.length < r.maxMessages && bytes < r.maxBytes) {
      let next: IteratorResult<McapMessage>
      try {
        next = await gen.messages.next()
      } catch (error) {
        cursor = null
        broken = { error }
        // what came before the error is good and goes first; the next continue-read tells of the error
        if (messages.length === 0) throw error
        break
      }
      if (old()) return
      if (next.done) {
        end = true
        break
      }
      const m = next.value
      // own copy: the reader's buffers hold many messages, and transferring one would detach the rest
      messages.push({ channelId: m.channelId, logNs: m.logNs, data: m.data.slice() })
      bytes += m.data.length
      // the turn lets a newer request in
      if (messages.length % 64 === 0) await y.tick()
    }
    let reachedNs = gen.endNs
    if (end) {
      cursor = null
      ended = reachedNs
    } else {
      // messages of the last one's time may still follow
      const last = messages[messages.length - 1]?.logNs
      if (last !== undefined) reachedNs = gen.back ? last + 1n : last - 1n
    }
    if (old()) return
    scope.postMessage({ type: 'batch', id: r.id, messages, end, reachedNs }, messages.map((m) => m.data.buffer as ArrayBuffer))
  } catch (e) {
    cursor = null
    fail(e, r.id)
  }
}

async function close(): Promise<void> {
  const c = cursor
  file = null
  cursor = null
  ended = null
  broken = null
  try {
    await c?.messages.return(undefined)
  } catch {
    // the file is closed either way
  }
}

const live = new LiveDecoder()
/** Results go to the page at most this often, whatever the message rate. */
const RESULT_EVERY_MS = 50
let resultTimer: ReturnType<typeof setTimeout> | null = null
/** The page's count of resets, as it was in the newest message from it. */
let epoch = 0

function sendResult(settled: boolean): void {
  if (resultTimer !== null) clearTimeout(resultTimer)
  resultTimer = null
  const result = live.flush()
  if (!result && !settled) return
  const transfer: Transferable[] = []
  for (const p of result?.points ?? []) transfer.push(p.t.buffer as ArrayBuffer, p.v.buffer as ArrayBuffer)
  if (result?.joints) transfer.push(result.joints.positions.buffer as ArrayBuffer)
  scope.postMessage({ type: 'live-result', epoch, result, settled }, transfer)
}

// Opens and closes run one at a time, in the order they came, after the reads before them. Reads run one at a time too: a read waits until the
// file opened before it can be read, which for a file that is being scanned is long before the scan ends.
scope.onmessage = ({ data }) => {
  if (data.type === 'close') {
    readable = busy = Promise.all([busy, reads]).then(close)
    return
  }
  if (data.type === 'live-channels') return live.setChannels(data.channels)
  if (data.type === 'live-inspect') return live.setInspect(data.ids)
  if (data.type === 'live-plot') return live.setPlot(data.channelId, data.fields)
  if (data.type === 'live-joints') return live.setJoints(data.channelId)
  if (data.type === 'live-reset') {
    epoch = data.epoch
    return live.reset()
  }
  if (data.type === 'live-flush') {
    epoch = data.epoch
    return sendResult(true)
  }
  if (data.type === 'live-records') {
    epoch = data.epoch
    // the ack is always sent: without it the page would wait for this batch forever. A throw is reported, not rethrown, so the page
    // does not take it for a crashed worker.
    try {
      live.push(data.records)
    } catch {
      scope.postMessage({ type: 'live-failed', message: 'A batch of live messages could not be decoded.' })
    }
    scope.postMessage({ type: 'live-ack', epoch })
    if (resultTimer === null) resultTimer = setTimeout(() => sendResult(false), RESULT_EVERY_MS)
    return
  }
  if (data.type === 'open') {
    const before = Promise.all([busy, reads])
    readable = new Promise<void>((ready) => (busy = before.then(() => open(data.file, ready))))
    return
  }
  if (data.fromNs !== undefined) newest++
  const turn = newest
  reads = Promise.all([reads, readable]).then(() => read(data, turn))
}
