import { useState } from 'react'
import { ChevronDown, ChevronRight, Copy } from 'lucide-react'
import { G1_CHANNEL } from '../../topics/g1Frame'
import { echoCommand, formatValue, type Folded } from '../../topics/messageTree'
import type { LatestMessage } from '../../topics/topicStore'
import { useThrottled } from './useThrottled'

/** The tree is drawn at most this often, whatever the rate of the topic. */
export const INSPECT_EVERY_MS = 100
/** Rows drawn at most; a message with more says so. */
const MAX_ROWS = 400

interface InspectorProps {
  topic: string
  message: LatestMessage | undefined
  /** Paths of this topic that are plotted now. */
  plotted: ReadonlySet<string>
  onPlot: (path: string) => void
  /** For a recording: its start, and how many seconds before the position are read. */
  recording?: { startNs: bigint; windowS: number }
}

const isFolded = (v: unknown): v is Folded => {
  if (v === null || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return o.kind === 'folded' && typeof o.count === 'number' && Array.isArray(o.first)
}
const isNumeric = (v: unknown) => typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean'
/** What a copy puts on the clipboard: the value whole, with no cutting or rounding. */
const exact = (v: unknown): string => (typeof v === 'string' ? v : String(v))

interface Row {
  path: string
  name: string
  depth: number
  kind: 'leaf' | 'branch' | 'folded'
  value?: unknown
  /** Text beside a branch or a folded list. */
  summary?: string
  open?: boolean
}

/** The visible rows of the message: branches that are open are walked, closed ones show only themselves. */
function rows(value: unknown, open: ReadonlySet<string>): { list: Row[]; cut: boolean } {
  const list: Row[] = []
  let cut = false
  const add = (r: Row): boolean => {
    if (list.length >= MAX_ROWS) {
      cut = true
      return false
    }
    list.push(r)
    return true
  }
  const children = (v: unknown): [string, string, unknown][] => {
    if (Array.isArray(v)) return v.map((x, i) => [`[${i}]`, `[${i}]`, x] as [string, string, unknown])
    return Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, k, x] as [string, string, unknown])
  }
  const walk = (v: unknown, path: string, name: string, depth: number): boolean => {
    if (isFolded(v)) {
      const range = v.min !== undefined && v.max !== undefined ? `, from ${formatValue(v.min)} to ${formatValue(v.max)}` : ''
      const isOpen = open.has(path)
      if (!add({ path, name, depth, kind: 'folded', summary: `${v.count} items${range}`, open: isOpen })) return false
      if (isOpen) {
        for (let i = 0; i < v.first.length; i++) if (!walk(v.first[i], `${path}[${i}]`, `[${i}]`, depth + 1)) return false
        if (!add({ path: `${path}#more`, name: '', depth: depth + 1, kind: 'leaf', summary: `The first ${v.first.length} of ${v.count} items are listed.` })) return false
      }
      return true
    }
    if (v !== null && typeof v === 'object') {
      const kids = children(v)
      const isOpen = open.has(path)
      if (!add({ path, name, depth, kind: 'branch', summary: Array.isArray(v) ? `${kids.length} items` : `${kids.length} fields`, open: isOpen })) return false
      if (isOpen) for (const [n, k, x] of kids) if (!walk(x, path ? (k.startsWith('[') ? `${path}${k}` : `${path}.${k}`) : k, n, depth + 1)) return false
      return true
    }
    return add({ path, name, depth, kind: 'leaf', value: v })
  }
  if (value !== null && typeof value === 'object') {
    for (const [n, k, x] of children(value)) if (!walk(x, k, n, 0)) break
  } else if (value !== undefined) {
    add({ path: '', name: '(value)', depth: 0, kind: 'leaf', value })
  }
  return { list, cut }
}

const small = 'inline-flex items-center gap-1 rounded-md border border-line-bold bg-raised px-2 min-h-8 text-xs font-semibold text-ink hover:border-line-hot disabled:opacity-60 disabled:hover:border-line-bold'

/**
 * The newest message of one topic as a tree. Lists over 32 items arrive folded (count, range, first 8). A number can be plotted, any
 * value can be copied, and the command that shows the topic in a ROS 2 terminal can be copied. It updates 10 times a second at most.
 */
export function Inspector({ topic, message, plotted, onPlot, recording }: InspectorProps) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [copied, setCopied] = useState('')
  const value = useThrottled(message, INSPECT_EVERY_MS)
  const view = rows(value?.value, open)

  const toggle = (path: string) =>
    setOpen((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

  const copy = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(`Copied ${what}.`)
    } catch {
      setCopied(`The browser did not allow copying ${what}. Select it and copy by hand.`)
    }
  }

  return (
    <section aria-labelledby="inspector-heading" className="rounded-xl border border-line bg-surface/80 p-3 flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="inspector-heading" className="text-base font-semibold text-ink">
          Inspector <span className="font-mono text-sm text-ink-soft break-all">{topic}</span>
        </h2>
        {/* the G1 frame is not a ROS topic */}
        {topic !== G1_CHANNEL.topic && (
          <button type="button" onClick={() => copy(echoCommand(topic), 'the command')} className={`${small} ml-auto`} aria-label={`Copy ros2 topic echo for ${topic}`}>
            <Copy className="w-3.5 h-3.5" aria-hidden="true" />
            Copy ros2 topic echo
          </button>
        )}
      </div>
      <p role="status" className="text-xs text-ink-muted min-h-4">{copied}</p>
      {!value ? (
        <p className="text-sm text-ink-soft">{recording ? `No message in the last ${recording.windowS} s before this position.` : 'No message yet. Messages are shown here as they arrive.'}</p>
      ) : (
        <>
          <p className="text-xs text-ink-muted">
            {recording
              ? `Newest message before this position, at ${(Number(value.receiveNs - recording.startNs) / 1e9).toFixed(3)} s of the recording.`
              : `Newest message, received at ${(Number(value.receiveNs) / 1e9).toFixed(3)} s on the bridge clock.`}
          </p>
          <ul aria-label={`Fields of ${topic}`} className="text-sm font-mono flex flex-col">
            {view.list.map((r) => (
              <li key={r.path} style={{ paddingLeft: `${r.depth * 1.1}rem` }} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-0.5 border-t border-line first:border-t-0">
                {r.kind === 'leaf' && r.summary !== undefined ? (
                  <span className="text-xs text-ink-muted font-sans">{r.summary}</span>
                ) : r.kind === 'leaf' ? (
                  <>
                    <span className="text-ink-soft">{r.name}</span>
                    <span className="text-ink break-all" data-value={r.path}>{formatValue(r.value)}</span>
                    <button type="button" className={small} onClick={() => copy(exact(r.value), `the value of ${r.path || r.name}`)} aria-label={`Copy value of ${r.path || r.name}`}>
                      <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                      Copy
                    </button>
                    {isNumeric(r.value) && (
                      <button type="button" className={small} disabled={plotted.has(r.path)} onClick={() => onPlot(r.path)} aria-label={`${plotted.has(r.path) ? 'Plotted' : 'Plot'} ${r.path}`}>
                        {plotted.has(r.path) ? 'Plotted' : 'Plot'}
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => toggle(r.path)}
                      aria-expanded={r.open}
                      aria-label={`${r.path}, ${r.summary}`}
                      className="inline-flex items-center gap-1 rounded-md px-1 min-h-8 text-ink hover:bg-raised"
                    >
                      {r.open ? <ChevronDown className="w-4 h-4" aria-hidden="true" /> : <ChevronRight className="w-4 h-4" aria-hidden="true" />}
                      <span aria-hidden="true">{r.name}</span>
                    </button>
                    <span className="text-xs text-ink-muted font-sans" aria-hidden="true">{r.summary}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
          {view.cut && <p className="text-xs text-ink-muted">Only the first {MAX_ROWS} rows are shown. Close some branches to see the rest.</p>}
        </>
      )}
    </section>
  )
}
