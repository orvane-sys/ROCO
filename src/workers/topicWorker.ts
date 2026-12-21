// Reads a recording (.mcap) off the page's main thread: it opens the file, finds its topics, and hands the page batches of raw
// messages from a time on. The page decodes only what it is showing. Nothing here talks to the network, and nothing is sent to a
// robot. Two branches: a recording (.mcap) it reads, and a live bridge whose messages the page hands over to be decoded.
import { LiveDecoder, type LiveRecord, type LiveResult, type PlotField } from '../topics/liveDecoder'
import { McapError, blobReadable, openMcap, type McapFile } from '../topics/mcapSource'
import type { ChannelInfo } from '../topics/types'

export type TopicRequest =
  | { type: 'open'; file: Blob }
  /** `fromNs` starts a new read at that time; leaving it out continues the read in progress. */
  | { type: 'read'; id: number; fromNs?: bigint; maxMessages: number; maxBytes: number }
  | { type: 'close' }
  /** The live branch: the topic list, what is shown, and the messages to decode. */
  | { type: 'live-channels'; channels: ChannelInfo[] }
  | { type: 'live-inspect'; ids: number[] }
  | { type: 'live-plot'; channelId: number; fields: PlotField[] }
  | { type: 'live-records'; records: LiveRecord[] }

export interface WireMessage {
  channelId: number
  logNs: bigint
  data: Uint8Array
}

export type TopicReply =
  | { type: 'progress'; fraction: number }
  | { type: 'opened'; channels: ChannelInfo[]; startNs: bigint; endNs: bigint; messageCount: bigint; indexed: boolean; warning?: string }
  | { type: 'failed'; code: string; message: string }
  | { type: 'batch'; id: number; messages: WireMessage[]; end: boolean }
  /** The worker took the live messages: the page may send the next ones. */
  | { type: 'live-ack' }
  | { type: 'live-result'; result: LiveResult }

const scope = self as unknown as { postMessage(m: TopicReply, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<TopicRequest>) => void) | null }

let file: McapFile | null = null
let cursor: AsyncGenerator<{ channelId: number; logNs: bigint; data: Uint8Array }> | null = null
let busy: Promise<void> = Promise.resolve()

function fail(e: unknown): void {
  if (e instanceof McapError) scope.postMessage({ type: 'failed', code: e.code, message: e.message })
  else scope.postMessage({ type: 'failed', code: 'corrupt', message: 'This recording could not be read.' })
}

async function open(blob: Blob): Promise<void> {
  try {
    file = null
    cursor = null
    const f = await openMcap(blobReadable(blob), { onProgress: (fraction) => scope.postMessage({ type: 'progress', fraction }) })
    file = f
    scope.postMessage({ type: 'opened', channels: f.channels, startNs: f.startNs, endNs: f.endNs, messageCount: f.messageCount, indexed: f.indexed, warning: f.warning })
  } catch (e) {
    fail(e)
  }
}

async function read(id: number, fromNs: bigint | undefined, maxMessages: number, maxBytes: number): Promise<void> {
  try {
    if (!file) throw new McapError('corrupt', 'No recording is open.')
    if (fromNs !== undefined || !cursor) {
      await cursor?.return(undefined)
      cursor = file.messages(fromNs)
    }
    const messages: WireMessage[] = []
    let bytes = 0
    let end = false
    while (messages.length < maxMessages && bytes < maxBytes) {
      const next = await cursor.next()
      if (next.done) {
        end = true
        cursor = null
        break
      }
      const m = next.value
      // own copy: the reader's buffers hold many messages, and transferring one would detach the rest
      messages.push({ channelId: m.channelId, logNs: m.logNs, data: m.data.slice() })
      bytes += m.data.length
    }
    scope.postMessage({ type: 'batch', id, messages, end }, messages.map((m) => m.data.buffer as ArrayBuffer))
  } catch (e) {
    cursor = null
    fail(e)
  }
}

const live = new LiveDecoder()
/** Results go to the page at most this often, whatever the message rate. */
const RESULT_EVERY_MS = 50
let resultTimer: ReturnType<typeof setTimeout> | null = null

function sendResult(): void {
  resultTimer = null
  const result = live.flush()
  if (!result) return
  const transfer: Transferable[] = []
  for (const p of result.points) transfer.push(p.t.buffer as ArrayBuffer, p.v.buffer as ArrayBuffer)
  scope.postMessage({ type: 'live-result', result }, transfer)
}

// Requests for a recording run one at a time, in the order they came: a read waits for the open before it.
scope.onmessage = ({ data }) => {
  if (data.type === 'close') {
    file = null
    cursor = null
    return
  }
  if (data.type === 'live-channels') return live.setChannels(data.channels)
  if (data.type === 'live-inspect') return live.setInspect(data.ids)
  if (data.type === 'live-plot') return live.setPlot(data.channelId, data.fields)
  if (data.type === 'live-records') {
    live.push(data.records)
    scope.postMessage({ type: 'live-ack' })
    if (resultTimer === null) resultTimer = setTimeout(sendResult, RESULT_EVERY_MS)
    return
  }
  busy = busy.then(() => (data.type === 'open' ? open(data.file) : read(data.id, data.fromNs, data.maxMessages, data.maxBytes)))
}
