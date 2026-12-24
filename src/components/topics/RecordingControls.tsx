import { useEffect, useRef, useState } from 'react'
import { Pause, Play, RotateCcw } from 'lucide-react'
import { SPEEDS } from '../../topics/recordingClock'
import type { RecordingSource, Transport } from '../../topics/recordingSource'

/** What playback is doing, in words. It never names the time, so a screen reader hears it only when something changed. */
function doing(t: Transport): string {
  if (!t.canPlay) return 'Stopped'
  if (t.seeking) return 'Seeking…'
  if (t.ended) return 'Ended'
  if (!t.playing) return 'Paused'
  if (t.waiting) return 'Waiting for the file to be read'
  return `Playing at ${t.speed}×${t.slow ? ', slower than asked' : ''}`
}

/** Play, speed and position of the open recording. The position is set on release, so dragging does not read the file at every step. */
export function RecordingControls({ source, transport: t }: { source: RecordingSource; transport: Transport }) {
  const [drag, setDrag] = useState<number | null>(null)
  const wanted = useRef<number | null>(null) // the same as drag, readable by an event that comes before the next render
  const slider = useRef<HTMLInputElement>(null)
  const reading = t.scanning !== null
  const spanS = Number(t.endNs - t.startNs) / 1e9
  const posS = Math.min(drag ?? Number(t.positionNs - t.startNs) / 1e9, spanS)

  const move = (second: number | null) => {
    wanted.current = second
    setDrag(second)
  }

  // The browser's own "change" event comes on release too, and it is the only one when a screen reader or voice control sets the slider
  // (React's onChange is its "input" event). Whichever comes first moves the recording; the others then find nothing wanted.
  useEffect(() => {
    const el = slider.current
    const commit = () => {
      const second = wanted.current
      wanted.current = null
      setDrag(null)
      if (second !== null) source.seek(source.getTransport().startNs + BigInt(Math.round(second * 1e9)))
    }
    const releases = ['change', 'pointerup', 'keyup']
    for (const name of releases) el?.addEventListener(name, commit)
    return () => {
      for (const name of releases) el?.removeEventListener(name, commit)
    }
  }, [source])

  return (
    <section
      aria-label="Playback of the recording"
      data-position={(Number(t.positionNs - t.startNs) / 1e9).toFixed(3)}
      className="rounded-xl border border-line bg-surface p-3 flex flex-wrap items-center gap-x-3 gap-y-2 md:sticky md:-top-4 md:z-20"
    >
      <button
        type="button"
        onClick={() => (t.playing ? source.pause() : source.play())}
        disabled={!t.canPlay}
        className="px-3 min-h-9 rounded-lg bg-accent-solid text-on-accent font-semibold text-sm flex items-center gap-1.5 disabled:opacity-50 shrink-0"
      >
        {t.playing ? <Pause className="w-4 h-4" aria-hidden="true" /> : t.ended ? <RotateCcw className="w-4 h-4" aria-hidden="true" /> : <Play className="w-4 h-4" aria-hidden="true" />}
        {t.playing ? 'Pause' : t.ended ? 'Play again' : 'Play'}
      </button>
      <label className="flex items-center gap-1.5 text-sm text-ink shrink-0">
        Speed
        <select value={t.speed} onChange={(e) => source.setSpeed(Number(e.target.value))} className="rounded-md border border-line-bold bg-raised px-2 min-h-9 text-sm text-ink">
          {SPEEDS.map((s) => (
            <option key={s} value={s}>{s}×</option>
          ))}
        </select>
      </label>
      <span className="text-sm font-mono text-ink tabular-nums shrink-0">
        {posS.toFixed(1)} s / {reading ? '…' : `${spanS.toFixed(1)} s`}
      </span>
      <input
        ref={slider}
        type="range"
        min={0}
        max={spanS}
        step="any"
        value={posS}
        disabled={reading || !t.canPlay}
        onChange={(e) => move(Number(e.target.value))}
        onKeyDown={(e) => {
          // the browser's own step of "any" is a hundredth of the recording; a tenth of a second is what one key press moves
          const by = { ArrowRight: 0.1, ArrowUp: 0.1, ArrowLeft: -0.1, ArrowDown: -0.1, PageUp: 1, PageDown: -1 }[e.key]
          if (by === undefined) return
          e.preventDefault()
          move(Math.min(spanS, Math.max(0, posS + by)))
        }}
        onPointerCancel={() => move(null)}
        onBlur={() => move(null)}
        aria-label="Recording position, seconds"
        aria-valuetext={`${posS.toFixed(1)} of ${spanS.toFixed(1)} seconds`}
        className="h-6 accent-accent min-w-24 basis-40 flex-1"
      />
      <span role="status" className="text-xs text-ink-soft">{doing(t)}</span>
      {reading && <p className="basis-full text-xs text-ink-soft">Reading the file, {Math.round((t.scanning ?? 0) * 100)} %. Jumping is available when that is done.</p>}
      {t.note && <p role="status" className="basis-full text-xs text-warn-ink">{t.note}</p>}
    </section>
  )
}
