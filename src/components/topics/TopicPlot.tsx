import { useEffect, useRef, useState } from 'react'
import { Download, Pause, Play, X } from 'lucide-react'
import type { PlotRef, TopicStore } from '../../topics/topicStore'
import type { FieldRing, Window } from '../../topics/fieldRing'
import { MAX_FIELDS } from '../../topics/fieldRing'
import { applySeries, extent, isAngleField, seriesCsv, seriesTitle, seriesUnit, type SeriesMode, type SeriesOptions } from '../../topics/series'
import { PLOT_WINDOWS } from '../../config/plotSets'
import { tickStep } from '../../utils/plotModel'
import { themeVar, useUiPrefs } from '../../services/uiPrefs'
import { downloadText, fileStamp } from '../../utils/download'

const PANEL_H = 110
const COLORS = ['--plot-s1', '--plot-s2'] as const
/** A line is broken where two points are further apart than this many times their usual spacing (and 0.25 s at least). */
const GAP_FACTOR = 3
const GAP_MIN_S = 0.25

const MODE_LABEL: Record<SeriesMode, string> = { raw: 'Raw', rate: 'Rate of change', average: 'Moving average of 5' }

const fmt = (x: number): string => (Number.isFinite(x) ? (Math.abs(x) >= 1000 || (x !== 0 && Math.abs(x) < 0.01) ? x.toExponential(2) : String(Number(x.toPrecision(4)))) : '–')

function medianGap(t: Float64Array): number {
  if (t.length < 2) return 0
  const d: number[] = []
  for (let i = 1; i < t.length; i++) d.push(t[i] - t[i - 1])
  d.sort((a, b) => a - b)
  return d[Math.floor(d.length / 2)]
}

interface DrawInput {
  w: Window
  t0: number
  t1: number
  windowS: number
  color: string
}

/** One series on its own canvas, with its own value scale (series of different units are never put on one axis). */
function draw(cv: HTMLCanvasElement, cssW: number, d: DrawInput): void {
  const dpr = window.devicePixelRatio || 1
  const W = Math.max(60, Math.floor(cssW))
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(PANEL_H * dpr)) {
    cv.width = Math.round(W * dpr)
    cv.height = Math.round(PANEL_H * dpr)
  }
  const ctx = cv.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  const surface = themeVar('--plot-surface')
  const grid = themeVar('--plot-grid')
  const axis = themeVar('--plot-axis')
  const muted = themeVar('--plot-muted')
  const L = 54
  const R = 8
  const T = 6
  const B = 18
  const pw = W - L - R
  const ph = PANEL_H - T - B
  ctx.fillStyle = surface
  ctx.fillRect(0, 0, W, PANEL_H)
  ctx.font = '11px ui-sans-serif, system-ui, sans-serif'

  // time grid: ticks every tickStep seconds back from the right edge
  const step = tickStep(d.windowS)
  ctx.lineWidth = 1
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  for (let k = 0; k * step <= d.windowS + 1e-9; k++) {
    const x = L + pw - (k * step * pw) / d.windowS
    ctx.strokeStyle = grid
    ctx.beginPath()
    ctx.moveTo(Math.round(x) + 0.5, T)
    ctx.lineTo(Math.round(x) + 0.5, T + ph)
    ctx.stroke()
    ctx.fillStyle = muted
    ctx.fillText(k === 0 ? '0 s' : `-${k * step} s`, Math.min(W - 14, Math.max(L + 8, x)), T + ph + 3)
  }
  ctx.strokeStyle = axis
  ctx.strokeRect(L + 0.5, T + 0.5, pw, ph)

  const e = extent(d.w.v)
  if (!e) {
    ctx.fillStyle = muted
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('No points in this window', L + pw / 2, T + ph / 2)
    return
  }
  let lo = e.min
  let hi = e.max
  if (hi - lo < 1e-12) {
    const pad = Math.max(1e-6, Math.abs(lo) * 0.1) || 1
    lo -= pad
    hi += pad
  } else {
    const pad = (hi - lo) * 0.08
    lo -= pad
    hi += pad
  }
  const y = (v: number) => T + ph - ((v - lo) / (hi - lo)) * ph
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = muted
  for (const v of [hi, (hi + lo) / 2, lo]) {
    ctx.fillText(fmt(v), L - 5, Math.min(T + ph - 5, Math.max(T + 5, y(v))))
  }

  const gap = Math.max(GAP_MIN_S, GAP_FACTOR * medianGap(d.w.t))
  ctx.save()
  ctx.beginPath()
  ctx.rect(L, T, pw, ph)
  ctx.clip()
  ctx.strokeStyle = d.color
  ctx.lineWidth = 1.6
  ctx.lineJoin = 'round'
  const x = (t: number) => L + ((t - d.t0) / d.windowS) * pw
  ctx.beginPath()
  let open = false
  for (let i = 0; i < d.w.t.length; i++) {
    const px = x(d.w.t[i])
    const py = y(d.w.v[i])
    if (!open || d.w.t[i] - d.w.t[i - 1] > gap) {
      ctx.moveTo(px, py)
      open = true
    } else ctx.lineTo(px, py)
  }
  ctx.stroke()
  // a lone point (no neighbour on either side) has no line, so mark each
  ctx.fillStyle = d.color
  for (let i = 0; i < d.w.t.length; i++) {
    const alone = (i === 0 || d.w.t[i] - d.w.t[i - 1] > gap) && (i === d.w.t.length - 1 || d.w.t[i + 1] - d.w.t[i] > gap)
    if (alone) ctx.fillRect(x(d.w.t[i]) - 1.5, y(d.w.v[i]) - 1.5, 3, 3)
  }
  ctx.restore()
}

interface PanelProps {
  index: number
  plotRef: PlotRef
  ring: FieldRing
  options: SeriesOptions
  t0: number
  t1: number
  windowS: number
  onOptions: (o: SeriesOptions) => void
  onRemove: () => void
  theme: string
  /** Set when the plot holds too few points for the window: the second of the recording it starts at. */
  startsAtS?: number
}

function SeriesPanel({ index, plotRef, ring, options, t0, t1, windowS, onOptions, onRemove, theme, startsAtS }: PanelProps) {
  const ref = useRef<HTMLCanvasElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(600)
  const w = applySeries(ring.window(t0, t1), options)
  const e = extent(w.v)
  const unit = seriesUnit(options)
  const title = seriesTitle(plotRef.topic, plotRef.path, options)
  const summary = e ? `${title}. Latest ${fmt(e.last)}, lowest ${fmt(e.min)}, highest ${fmt(e.max)}, ${w.v.length} points in the window.` : `${title}. No points in the window.`
  const idBase = `ser-${index}`

  useEffect(() => {
    const el = box.current
    if (!el) return
    setWidth(el.clientWidth)
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    if (ref.current) draw(ref.current, width, { w, t0, t1, windowS, color: themeVar(COLORS[index % COLORS.length]) })
  })
  void theme // read so a theme change re-renders this panel and the colours are read again

  const field = 'rounded-md border border-line-bold bg-raised px-2 min-h-8 text-xs text-ink'
  return (
    <li className="rounded-lg border border-line bg-surface/80 p-2 flex flex-col gap-1" data-series={plotRef.key}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-ink font-mono break-all min-w-0">{title}</h3>
        <span className="text-xs text-ink-muted" data-held={ring.length} data-latest={e?.last} data-min={e?.min} data-max={e?.max} data-points={w.v.length}>
          {e ? `latest ${fmt(e.last)}${unit ? ` ${unit}` : ''}, range ${fmt(e.min)} to ${fmt(e.max)}; ` : ''}{ring.length} points held
        </span>
        <button type="button" onClick={onRemove} aria-label={`Remove ${title} from the plot`} className="ml-auto inline-flex items-center gap-1 rounded-md border border-line-bold bg-raised px-2 min-h-8 text-xs font-semibold text-ink hover:border-line-hot">
          <X className="w-3.5 h-3.5" aria-hidden="true" />
          Remove
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1 text-xs text-ink-soft">
          Show as
          <select value={options.mode} onChange={(ev) => onOptions({ ...options, mode: ev.target.value as SeriesMode })} className={field}>
            {(Object.keys(MODE_LABEL) as SeriesMode[]).map((m) => (
              <option key={m} value={m}>{MODE_LABEL[m]}</option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1 text-xs text-ink-soft">
          <input type="checkbox" checked={options.degrees} onChange={(ev) => onOptions({ ...options, degrees: ev.target.checked })} className="w-4 h-4" />
          Radians shown as degrees
        </label>
      </div>
      <div ref={box} className="w-full">
        <canvas ref={ref} role="img" aria-label={summary} id={idBase} style={{ width: '100%', height: PANEL_H }} className="block rounded-md" />
      </div>
      {startsAtS !== undefined && <p className="text-xs text-ink-muted">Starts at {startsAtS.toFixed(1)} s: a plot holds {ring.capacity} points.</p>}
    </li>
  )
}

interface TopicPlotProps {
  store: TopicStore
  plotted: PlotRef[]
  /** The window and the per-field options belong to the surface (a saved layout sets them), so they come in as props. */
  windowS: number
  onWindow: (s: number) => void
  opts: Record<string, SeriesOptions>
  onOpts: (next: Record<string, SeriesOptions>) => void
  /** For a recording: its start and its position, in seconds of its own clock. The window ends at the position. */
  recording?: { startS: number; endS: number }
}

/**
 * The plotted fields of the shown topics, one small plot each on a shared time window. The window ends at the newest point (the bridge's
 * clock, not this page's). Pause freezes the end while the rings keep filling; the slider then moves back through what is held. A recording
 * has its own controls for that (RecordingControls), so there the window ends at the position and both are left out.
 * Rate of change and the moving average are worked out here, on the plotted points. A CSV of the window as drawn can be saved.
 */
export function TopicPlot({ store, plotted, windowS, onWindow, opts, onOpts, recording }: TopicPlotProps) {
  const [frozenEnd, setFrozenEnd] = useState<number | null>(null)
  const [back, setBack] = useState(0)
  const [note, setNote] = useState('')
  const { resolvedTheme } = useUiPrefs()

  const rings = plotted.map((p) => ({ p, ring: store.rings.peek(p.key) })).filter((x): x is { p: PlotRef; ring: FieldRing } => x.ring !== null)
  const newest = rings.reduce((m, x) => Math.max(m, x.ring.newest), -Infinity)
  const oldest = rings.reduce((m, x) => Math.min(m, x.ring.oldest), Infinity)
  const paused = !recording && frozenEnd !== null
  // the rings keep evicting while paused, so how far back one can look shrinks; the window, the slider and the text all use the same clamped value
  const reach = paused && Number.isFinite(oldest) ? Math.max(0, (frozenEnd as number) - oldest) : 0
  const backNow = Math.min(back, reach)
  const end = recording ? recording.endS : paused ? (frozenEnd as number) - backNow : newest
  const t1 = Number.isFinite(end) ? end : 0
  const t0 = t1 - windowS

  const optionsOf = (p: PlotRef): SeriesOptions => opts[p.key] ?? { mode: 'raw', degrees: isAngleField(p.path) }
  const titleOf = (p: PlotRef) => seriesTitle(p.topic, p.path, optionsOf(p))

  const exportCsv = () => {
    const columns = rings.map(({ p, ring }) => ({ name: titleOf(p), points: applySeries(ring.window(t0, t1), optionsOf(p)) }))
    downloadText(`roco_fields_${fileStamp()}.csv`, seriesCsv(columns, t0), 'text/csv')
    setNote(`Saved ${columns.length} ${columns.length === 1 ? 'series' : 'series'} of the ${windowS} s window as a CSV file.`)
  }

  const pause = () => {
    setBack(0)
    setFrozenEnd(Number.isFinite(newest) ? newest : null)
  }
  const resume = () => {
    setFrozenEnd(null)
    setBack(0)
  }

  if (plotted.length === 0) {
    return (
      <section aria-labelledby="plot-heading" className="rounded-xl border border-line bg-surface/80 p-3 flex flex-col gap-1">
        <h2 id="plot-heading" className="text-base font-semibold text-ink">Plot</h2>
        <p className="text-sm text-ink-soft">Nothing is plotted. Choose Plot beside a number in the inspector, or in the field search. Up to {MAX_FIELDS} fields can be plotted at once.</p>
      </section>
    )
  }

  return (
    <section aria-labelledby="plot-heading" className="rounded-xl border border-line bg-surface/80 p-3 flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="plot-heading" className="text-base font-semibold text-ink">Plot ({plotted.length})</h2>
        <label className="flex items-center gap-1 text-sm text-ink-soft">
          Window
          <select value={windowS} onChange={(ev) => onWindow(Number(ev.target.value))} className="rounded-md border border-line-bold bg-raised px-2 min-h-9 text-sm text-ink">
            {PLOT_WINDOWS.map((s) => (
              <option key={s} value={s}>{s} s</option>
            ))}
          </select>
        </label>
        {!recording && (
          <button
            type="button"
            onClick={paused ? resume : pause}
            aria-pressed={paused}
            className="inline-flex items-center gap-2 rounded-lg border border-line-bold bg-raised px-3 min-h-9 text-sm font-semibold text-ink hover:border-line-hot"
          >
            {paused ? <Play className="w-4 h-4" aria-hidden="true" /> : <Pause className="w-4 h-4" aria-hidden="true" />}
            {paused ? 'Resume' : 'Pause'}
          </button>
        )}
        <button type="button" onClick={exportCsv} className="inline-flex items-center gap-2 rounded-lg border border-line-bold bg-raised px-3 min-h-9 text-sm font-semibold text-ink hover:border-line-hot">
          <Download className="w-4 h-4" aria-hidden="true" />
          Export CSV
        </button>
      </div>
      {paused && (
        <label className="flex flex-wrap items-center gap-2 text-sm text-ink-soft">
          Look back
          <input
            type="range"
            min={0}
            max={Math.max(0, Math.floor(reach * 10) / 10)}
            step={0.1}
            value={backNow}
            onChange={(ev) => setBack(Number(ev.target.value))}
            aria-valuetext={`${backNow.toFixed(1)} seconds before the moment of the pause`}
            className="w-64 max-w-full"
          />
          <span className="text-xs text-ink-muted">{backNow.toFixed(1)} s before the pause. Paused: new points still arrive and are kept.</span>
        </label>
      )}
      <p role="status" className="text-xs text-ink-muted min-h-4">{note}</p>
      <ul aria-label="Plotted fields" className="flex flex-col gap-2">
        {rings.map(({ p, ring }, i) => (
          <SeriesPanel
            key={p.key}
            index={i}
            plotRef={p}
            ring={ring}
            options={optionsOf(p)}
            t0={t0}
            t1={t1}
            windowS={windowS}
            theme={resolvedTheme}
            startsAtS={recording && ring.length === ring.capacity && ring.oldest > Math.max(t0, recording.startS) ? ring.oldest - recording.startS : undefined}
            onOptions={(o) => onOpts({ ...opts, [p.key]: o })}
            onRemove={() => {
              store.unplot(p.topic, p.path)
              setNote(`Removed ${titleOf(p)}.`)
            }}
          />
        ))}
      </ul>
    </section>
  )
}
