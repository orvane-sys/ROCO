import { useEffect, useRef, useState } from 'react'
import type { TopicReply, TopicRequest } from '../../workers/topicWorker'
import type { ChannelInfo } from '../../topics/types'

export interface OpenedRecording {
  name: string
  size: number
  channels: ChannelInfo[]
  startNs: bigint
  endNs: bigint
  messageCount: bigint
  indexed: boolean
  warning?: string
}

export type RecordingState =
  | { phase: 'none' }
  | { phase: 'opening'; name: string; fraction: number }
  | { phase: 'failed'; name: string; message: string }
  | { phase: 'open'; recording: OpenedRecording }

/**
 * Reads a recording's index in a worker (a file worker, never a blob: the page's policy forbids that) and says what is in it. The
 * worker is stopped when another file is chosen, the recording is closed, or the page leaves the workbench. Nothing is sent anywhere.
 */
export function useRecording(initial: File | null): { state: RecordingState; open: (file: File) => void; close: () => void } {
  const [state, setState] = useState<RecordingState>({ phase: 'none' })
  const worker = useRef<Worker | null>(null)

  const stop = () => {
    worker.current?.terminate()
    worker.current = null
  }
  const open = (file: File) => {
    stop()
    setState({ phase: 'opening', name: file.name, fraction: 0 })
    const w = new Worker(new URL('../../workers/topicWorker.ts', import.meta.url), { type: 'module' })
    worker.current = w
    w.onmessage = (e: MessageEvent<TopicReply>) => {
      if (worker.current !== w) return
      const m = e.data
      if (m.type === 'progress') setState({ phase: 'opening', name: file.name, fraction: m.fraction })
      else if (m.type === 'failed') {
        setState({ phase: 'failed', name: file.name, message: m.message })
        stop()
      } else if (m.type === 'opened') {
        setState({ phase: 'open', recording: { name: file.name, size: file.size, channels: m.channels, startNs: m.startNs, endNs: m.endNs, messageCount: m.messageCount, indexed: m.indexed, warning: m.warning } })
      }
    }
    w.onerror = () => {
      if (worker.current !== w) return
      setState({ phase: 'failed', name: file.name, message: 'The reader for recordings could not start.' })
      stop()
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
    if (first.current) open(first.current)
    return stop
  }, [])

  return { state, open, close }
}
