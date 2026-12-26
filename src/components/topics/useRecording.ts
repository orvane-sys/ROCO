import { useEffect, useRef, useState } from 'react'
import type { TopicReply, TopicRequest } from '../../workers/topicWorker'
import { RecordingSource } from '../../topics/recordingSource'
import { TopicStore, type WorkerLike } from '../../topics/topicStore'
import { partText, whyNotLoaded, workerFailure } from '../../utils/loadPart'

export interface OpenedRecording {
  name: string
  size: number
  /** Null while a file without an index is still being read. */
  messageCount: bigint | null
  warning?: string
  /** The recording's own topics, plots and messages, and what plays them. */
  store: TopicStore
  source: RecordingSource
}

export type RecordingState =
  | { phase: 'none' }
  | { phase: 'opening'; name: string; fraction: number }
  /** `notLoaded`: the reader's own file is missing, so `message` is about the page and not about the recording. */
  | { phase: 'failed'; name: string; message: string; notLoaded?: boolean }
  | { phase: 'open'; recording: OpenedRecording }

const newWorker = () => new Worker(new URL('../../workers/topicWorker.ts', import.meta.url), { type: 'module' })

/**
 * Reads a recording in a worker (a file worker, never a blob: the page's policy forbids that) and plays it into a store of its own, beside the
 * bridge's. The worker is kept while the recording is open, because playing reads on. Both are stopped when another file is chosen, the
 * recording is closed, or the page leaves the workbench. Nothing is sent anywhere.
 */
export function useRecording(initial: File | null): { state: RecordingState; open: (file: File) => void; close: () => void } {
  const [state, setState] = useState<RecordingState>({ phase: 'none' })
  const worker = useRef<Worker | null>(null)
  const player = useRef<{ store: TopicStore; source: RecordingSource } | null>(null)
  const mounted = useRef(false)

  const stop = () => {
    worker.current?.terminate()
    worker.current = null
    player.current?.store.dispose()
    player.current = null
  }
  const open = (file: File) => {
    if (!mounted.current) return // a dropped file can be read only after the page was left; nobody would stop its workers
    stop()
    setState({ phase: 'opening', name: file.name, fraction: 0 })
    const w = newWorker()
    worker.current = w
    const fail = (message: string, notLoaded = false) => {
      setState({ phase: 'failed', name: file.name, message, notLoaded })
      stop()
    }
    w.onmessage = (e: MessageEvent<TopicReply>) => {
      if (worker.current !== w) return
      const m = e.data
      if (m.type === 'progress') {
        if (!player.current) setState({ phase: 'opening', name: file.name, fraction: m.fraction })
      } else if (m.type === 'failed' && m.id === undefined) fail(m.message)
      else {
        const p = (player.current ??= newPlayer((request) => w.postMessage(request)))
        p.source.onReply(m)
        if (m.type !== 'opened' && m.type !== 'scanning') return
        p.store.open()
        const done = m.type === 'opened'
        setState({ phase: 'open', recording: { name: file.name, size: file.size, messageCount: done ? m.messageCount : null, warning: done ? m.warning : undefined, ...p } })
      }
    }
    w.onerror = (e) => {
      if (worker.current !== w) return
      if (player.current) fail('The reader for recordings stopped.')
      else if (workerFailure(e) === 'crashed') fail('The reader for recordings could not start.')
      else
        void whyNotLoaded().then((why) => {
          if (worker.current === w) fail(partText(why), true) // not when the file was closed or replaced meanwhile
        })
    }
    const request: TopicRequest = { type: 'open', file }
    w.postMessage(request)
  }
  const close = () => {
    stop()
    setState({ phase: 'none' })
  }

  const first = useRef(initial)
  useEffect(() => {
    mounted.current = true
    if (first.current) open(first.current)
    return () => {
      mounted.current = false
      stop()
    }
  }, [])

  return { state, open, close }
}

function newPlayer(send: (request: TopicRequest) => void): { store: TopicStore; source: RecordingSource } {
  let source!: RecordingSource
  const store = new TopicStore({
    makeSource: (events, hooks) => (source = new RecordingSource({ events, hooks, send })),
    makeWorker: () => newWorker() as unknown as WorkerLike,
  })
  return { store, source }
}
