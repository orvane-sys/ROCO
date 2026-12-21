import { useDeferredValue, useId, useMemo, useState } from 'react'
import { Search } from 'lucide-react'
import { buildFieldIndex, searchFields, type FieldEntry } from '../../topics/fieldIndex'
import type { ChannelInfo } from '../../topics/types'

interface FieldSearchProps {
  channels: ChannelInfo[]
  /** Both actions are only offered for a live source; a recording's fields are listed and not yet drawn. */
  onPlot?: (entry: FieldEntry) => void
  onInspect?: (entry: FieldEntry) => void
}

const SHOWN = 12

/** One box over every field of every topic. A result reads `topic · path · type`; Enter plots it, and "Inspect" shows the topic's message. */
export function FieldSearch({ channels, onPlot, onInspect }: FieldSearchProps) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listId = useId()
  // the index is built from the schemas once per topic list, not per keystroke
  const index = useMemo(() => buildFieldIndex(channels), [channels])
  const q = useDeferredValue(query.trim())
  const results = useMemo(() => (q ? searchFields(index, q, SHOWN) : []), [index, q])
  const act = onPlot !== undefined || onInspect !== undefined
  const at = Math.min(active, Math.max(0, results.length - 1))

  return (
    <section aria-labelledby="field-search-heading" className="rounded-xl border border-line bg-surface/80 p-3 flex flex-col gap-2">
      <h2 id="field-search-heading" className="text-base font-semibold text-ink">Find a field</h2>
      <div className="relative max-w-md">
        <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
        <input
          id="field-search"
          type="text"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setActive(0)
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setActive(Math.min(results.length - 1, at + 1))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setActive(Math.max(0, at - 1))
            } else if (e.key === 'Enter' && results[at]) {
              e.preventDefault()
              onPlot?.(results[at])
            }
          }}
          aria-label="Search every field of every topic"
          aria-controls={listId}
          autoComplete="off"
          spellCheck={false}
          placeholder="position, pose.x, imu…"
          className="w-full bg-surface border border-line-strong rounded-lg pl-8 pr-3 py-1.5 text-sm text-ink placeholder-ink-muted focus:border-accent focus:outline-none"
        />
      </div>
      <p role="status" className="sr-only">{q ? `${results.length} fields found${results[at] ? `. Selected ${at + 1}: ${results[at].topic} ${results[at].path}${onPlot ? '. Enter plots it' : ''}` : ''}` : ''}</p>
      <div id={listId} className="text-sm">
        {q && results.length === 0 && <p className="text-ink-soft">No field matches “{q}”. Only numeric fields are listed.</p>}
        {results.length > 0 && (
          <ul className="flex flex-col gap-1">
            {results.map((r, i) => (
              <li key={`${r.topic}|${r.path}`} aria-current={i === at ? 'true' : undefined} className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg px-2 py-1 ${i === at ? 'bg-accent-soft/50' : ''}`}>
                <span aria-hidden="true" className={`w-3 shrink-0 font-semibold text-accent ${i === at ? '' : 'invisible'}`}>›</span>
                <span className="font-mono text-ink break-all">{r.topic}</span>
                <span aria-hidden="true" className="text-ink-muted">·</span>
                <span className="font-mono text-ink break-all">{r.path}</span>
                <span aria-hidden="true" className="text-ink-muted">·</span>
                <span className="font-mono text-xs text-ink-soft">{r.fieldType}</span>
                {act && (
                  <span className="ml-auto flex gap-2">
                    {onPlot && (
                      <button type="button" disabled={r.dynamic} title={r.dynamic ? 'This list has no fixed length: give it an index, for example [0].' : undefined} onClick={() => onPlot(r)} aria-label={`Plot ${r.topic} ${r.path}`} className="rounded-md border border-line-bold bg-raised px-2 min-h-8 text-xs font-semibold text-ink hover:border-line-hot disabled:opacity-60">Plot</button>
                    )}
                    {onInspect && (
                      <button type="button" onClick={() => onInspect(r)} aria-label={`Inspect ${r.topic}`} className="rounded-md border border-line-bold bg-raised px-2 min-h-8 text-xs font-semibold text-ink hover:border-line-hot">Inspect</button>
                    )}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}
