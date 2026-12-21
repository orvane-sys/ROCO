import { useEffect, useMemo, useRef, useState } from 'react'
import { Search } from 'lucide-react'
import type { ChannelInfo } from '../../topics/types'
import type { ShownTopic } from '../../topics/topicStore'

/** The most rows drawn at once; a robot can list thousands, and the search narrows them. */
export const MAX_ROWS = 400

interface TopicListProps {
  channels: ChannelInfo[]
  shown: ShownTopic[]
  /** A live source: it has bandwidth and age, and topics can be shown. A recording has neither. */
  live: boolean
  onShow?: (topic: string) => void
  onHide?: (topic: string) => void
}

const fmtRate = (hz: number | undefined) => (hz === undefined ? '' : hz >= 100 ? hz.toFixed(0) : hz >= 10 ? hz.toFixed(1) : hz.toFixed(2))
const fmtBandwidth = (bps: number | undefined) => (bps === undefined ? '' : bps >= 1048576 ? `${(bps / 1048576).toFixed(1)} MB/s` : bps >= 1024 ? `${(bps / 1024).toFixed(1)} kB/s` : `${bps.toFixed(0)} B/s`)
const fmtAge = (ms: number | undefined) => (ms === undefined ? '' : ms < 1000 ? '<1 s' : ms < 60000 ? `${(ms / 1000).toFixed(0)} s` : `${Math.floor(ms / 60000)} min`)

/** Bandwidth and age of the shown topics, measured here once a second from the page's own counts. */
function useTraffic(shown: ShownTopic[], live: boolean): Map<string, { bps: number; ageMs: number | undefined }> {
  const latest = useRef(shown)
  useEffect(() => {
    latest.current = shown
  })
  const prev = useRef(new Map<string, { bytes: number; at: number }>())
  const [out, setOut] = useState(() => new Map<string, { bps: number; ageMs: number | undefined }>())
  useEffect(() => {
    if (!live) return
    const tick = () => {
      const now = performance.now()
      const next = new Map<string, { bps: number; ageMs: number | undefined }>()
      const seen = new Map<string, { bytes: number; at: number }>()
      for (const s of latest.current) {
        const before = prev.current.get(s.topic)
        const dt = before ? (now - before.at) / 1000 : 0
        const bps = before && dt > 0 && s.bytes >= before.bytes ? (s.bytes - before.bytes) / dt : 0
        next.set(s.topic, { bps, ageMs: s.lastMs === null ? undefined : now - s.lastMs })
        seen.set(s.topic, { bytes: s.bytes, at: now })
      }
      prev.current = seen
      setOut(next)
    }
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [live])
  return out
}

/** One row per topic: name, type, publishers (blank: neither source knows them), rate, and for a live source bandwidth and age. A plain table. */
export function TopicList({ channels, shown, live, onShow, onHide }: TopicListProps) {
  const [query, setQuery] = useState('')
  const [type, setType] = useState('')
  const [hasData, setHasData] = useState(false)
  const [subscribed, setSubscribed] = useState(false)
  const traffic = useTraffic(shown, live)
  const shownBy = useMemo(() => new Map(shown.map((s) => [s.topic, s])), [shown])
  const types = useMemo(() => [...new Set(channels.map((c) => c.type))].sort(), [channels])

  const rows = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    return channels.filter((c) => {
      if (type && c.type !== type) return false
      const s = shownBy.get(c.topic)
      if (subscribed && !s) return false
      if (hasData && !((c.rateHz ?? 0) > 0 || (s?.forwarded ?? 0) > 0)) return false
      const hay = `${c.topic} ${c.type}`.toLowerCase()
      return words.every((w) => hay.includes(w))
    })
  }, [channels, shownBy, query, type, hasData, subscribed])
  const drawn = rows.slice(0, MAX_ROWS)
  const field = 'bg-surface border border-line-strong rounded-lg px-2 py-1 text-sm text-ink focus:border-accent focus:outline-none'

  return (
    <section aria-labelledby="topic-list-heading" className="rounded-xl border border-line bg-surface/80 p-3 flex flex-col gap-3">
      <h2 id="topic-list-heading" className="text-base font-semibold text-ink">
        Topics <span className="text-sm font-normal text-ink-soft">({rows.length === channels.length ? channels.length : `${rows.length} of ${channels.length}`})</span>
      </h2>
      <div role="group" aria-label="Filter the topics" className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="relative min-w-[12rem] flex-1 max-w-sm">
          <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
          <input
            id="topic-filter"
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Filter topics by name or type"
            placeholder="Filter by name or type…"
            className={`${field} w-full pl-8`}
          />
        </div>
        <label className="flex items-center gap-2 text-sm text-ink-soft">
          Type
          <select value={type} onChange={(e) => setType(e.target.value)} className={`${field} max-w-[14rem]`}>
            <option value="">All types</option>
            {types.map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm text-ink-soft">
          <input type="checkbox" checked={hasData} onChange={(e) => setHasData(e.target.checked)} className="w-4 h-4 accent-[var(--color-accent)]" />
          Has data
        </label>
        {live && (
          <label className="flex items-center gap-2 text-sm text-ink-soft">
            <input type="checkbox" checked={subscribed} onChange={(e) => setSubscribed(e.target.checked)} className="w-4 h-4 accent-[var(--color-accent)]" />
            Subscribed
          </label>
        )}
      </div>

      {channels.length === 0 ? (
        <p className="text-sm text-ink-soft">No topics listed yet.</p>
      ) : rows.length === 0 ? (
        <p role="status" className="text-sm text-ink-soft">No topic matches. Clear the filter or choose another type.</p>
      ) : (
        <div className="relative overflow-x-auto">
          <table className="w-full text-sm text-left tabular-nums">
            <caption className="sr-only">Topics, with their type and rate{live ? ', and for the subscribed ones bandwidth and age' : ''}</caption>
            <thead className="text-ink-soft whitespace-nowrap">
              <tr>
                <th scope="col" className="px-2 py-1.5 font-medium">Topic</th>
                <th scope="col" className="px-2 py-1.5 font-medium">Type</th>
                <th scope="col" className="px-2 py-1.5 font-medium">Publishers</th>
                <th scope="col" className="px-2 py-1.5 font-medium text-right">Rate (Hz)</th>
                {live && <th scope="col" className="px-2 py-1.5 font-medium text-right">Bandwidth</th>}
                {live && <th scope="col" className="px-2 py-1.5 font-medium text-right">Age</th>}
                {live && <th scope="col" className="px-2 py-1.5 font-medium"><span className="sr-only">Subscription</span></th>}
              </tr>
            </thead>
            <tbody>
              {drawn.map((c) => {
                const s = shownBy.get(c.topic)
                const t = traffic.get(c.topic)
                return (
                  <tr key={c.id} className="border-t border-line/70 align-top">
                    <th scope="row" className="px-2 py-1.5 font-mono font-normal text-ink break-all">{c.topic}</th>
                    <td className="px-2 py-1.5 font-mono text-xs text-ink-soft break-all">{c.type}</td>
                    <td className="px-2 py-1.5" />
                    <td className="px-2 py-1.5 text-right">{fmtRate(s?.rateHz ?? c.rateHz)}</td>
                    {live && <td className="px-2 py-1.5 text-right">{s ? fmtBandwidth(t?.bps) : ''}</td>}
                    {live && <td className="px-2 py-1.5 text-right">{s ? fmtAge(t?.ageMs) : ''}</td>}
                    {live && (
                      <td className="px-2 py-1.5 text-right">
                        {s ? (
                          <button type="button" onClick={() => onHide?.(c.topic)} aria-label={`Stop showing ${c.topic}`} className="rounded-md border border-line-bold bg-raised px-2 min-h-8 text-xs font-semibold text-ink hover:border-line-hot">Stop</button>
                        ) : (
                          <button type="button" onClick={() => onShow?.(c.topic)} aria-label={`Show ${c.topic}`} className="rounded-md border border-line-bold bg-raised px-2 min-h-8 text-xs font-semibold text-ink hover:border-line-hot">Show</button>
                        )}
                      </td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {rows.length > drawn.length && (
        <p role="status" className="text-sm text-ink-soft">The first {MAX_ROWS} of {rows.length} are drawn. Type in the filter to narrow them.</p>
      )}
    </section>
  )
}
