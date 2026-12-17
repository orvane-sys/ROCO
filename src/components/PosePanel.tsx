import { useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import { RotateCcw, X } from 'lucide-react'
import { getPose, resetPose, setPoseJoint, stopPose, subscribePose, type PoseJoint } from '../utils/manualPose'

const DEG = 180 / Math.PI

/** A joint's value in what its slider shows: degrees for a turning joint, millimetres for a sliding one. */
const toShown = (j: PoseJoint, v: number) => (j.kind === 'prismatic' ? v * 1000 : v * DEG)
const fromShown = (j: PoseJoint, s: number) => (j.kind === 'prismatic' ? s / 1000 : s / DEG)
const unit = (j: PoseJoint) => (j.kind === 'prismatic' ? 'mm' : '°')
const spoken = (j: PoseJoint, s: number) => `${s.toFixed(1)} ${j.kind === 'prismatic' ? 'millimetres' : 'degrees'}`

/** Slider keys: 1 (° or mm) for an arrow, 10 for Page Up/Down, to a whole unit. The slider keeps step="any": HTML steps count from min,
 * and the limits are not whole degrees (the G1 hip pitch runs from −2.5307 rad, about −145.0003°), so a step would snap off whole values. */
const KEY_STEPS = new Map([
  ['ArrowRight', 1],
  ['ArrowUp', 1],
  ['ArrowLeft', -1],
  ['ArrowDown', -1],
  ['PageUp', 10],
  ['PageDown', -10],
])

function onSliderKey(e: KeyboardEvent<HTMLInputElement>, j: PoseJoint, shown: number) {
  if (e.altKey || e.ctrlKey || e.metaKey) return
  const step = KEY_STEPS.get(e.key)
  let next: number
  if (step !== undefined) next = Math.round(shown + step)
  else if (e.key === 'Home') next = toShown(j, j.lower)
  else if (e.key === 'End') next = toShown(j, j.upper)
  else return
  e.preventDefault()
  setPoseJoint(j.name, fromShown(j, next)) // brought inside the range there
}

/**
 * The joint's value as a number to type. What is typed is a draft until Enter or leaving the box, so the "−" of "−5" or the "1" on
 * the way to "15" is never clamped or put back; then a number is brought inside the range and applied, anything else is dropped.
 * Escape drops the draft.
 */
function PoseNumber({ j, shown }: { j: PoseJoint; shown: number }) {
  const [draft, setDraft] = useState<string | null>(null)
  const text = shown.toFixed(1)
  const commit = () => {
    const v = draft === null || draft === text || draft.trim() === '' ? Number.NaN : Number(draft)
    if (Number.isFinite(v)) setPoseJoint(j.name, fromShown(j, v))
    setDraft(null)
  }
  return (
    <input
      type="number"
      step="any"
      inputMode="decimal"
      aria-label={`${j.name} value`}
      value={draft ?? text}
      onFocus={() => setDraft(text)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit()
        else if (e.key === 'Escape') setDraft(null)
      }}
      className="shrink-0 w-[9ch] min-h-6 px-1 py-0.5 rounded border border-line-strong bg-surface font-mono text-xs text-ink text-right tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
    />
  )
}

/**
 * One slider per movable joint of the robot in the 3D view, while it is posed by hand. Only the view moves: nothing is sent.
 * Shown by the 3D view beside its canvas (under it on a narrow screen) while posing; Stop posing closes it. `note` names the
 * joints that have no slider because the file gives them no range ('' for none).
 */
export function PosePanel({ note }: { note: string }) {
  const pose = useSyncExternalStore(subscribePose, getPose)
  if (!pose) return null
  return (
    <section
      aria-labelledby="pose-heading"
      className="shrink-0 h-1/2 sm:h-auto sm:w-72 sm:pt-14 flex flex-col border-t sm:border-t-0 sm:border-l border-line bg-surface text-sm"
    >
      <div className="shrink-0 flex flex-wrap items-center justify-end gap-1.5 px-3 py-2 border-b border-line">
        <h3 id="pose-heading" className="max-sm:sr-only font-semibold text-ink mr-auto">
          Pose joints
        </h3>
        <button
          type="button"
          onClick={resetPose}
          className="px-2.5 min-h-9 rounded-lg border border-line-strong bg-surface text-ink hover:bg-raised flex items-center gap-1.5"
        >
          <RotateCcw className="w-4 h-4" aria-hidden="true" />
          Back to zero
        </button>
        <button
          type="button"
          onClick={stopPose}
          className="px-2.5 min-h-9 rounded-lg bg-accent-solid text-on-accent font-semibold hover:bg-accent-solid/85 flex items-center gap-1.5"
        >
          <X className="w-4 h-4" aria-hidden="true" />
          Stop posing
        </button>
      </div>
      <p className="shrink-0 px-3 pt-2 text-xs text-ink-soft">Moves the 3D view only. Nothing is sent to a robot.</p>
      <ul className="flex-1 min-h-0 overflow-y-auto px-3 py-2 flex flex-col gap-2">
        {pose.joints.map((j) => {
          const shown = toShown(j, pose.values.get(j.name) ?? 0)
          const id = `pose-${j.name}`
          return (
            <li key={j.name} className="flex flex-col">
              <div className="flex items-center gap-1.5 min-w-0">
                <label htmlFor={id} className="min-w-0 flex-1 truncate text-ink" title={j.name}>
                  {j.name}
                </label>
                <PoseNumber j={j} shown={shown} />
                <span className="shrink-0 w-[2ch] font-mono text-xs text-ink-soft" aria-hidden="true">
                  {unit(j)}
                </span>
              </div>
              <input
                id={id}
                type="range"
                min={toShown(j, j.lower)}
                max={toShown(j, j.upper)}
                step="any"
                value={shown}
                onChange={(e) => setPoseJoint(j.name, fromShown(j, Number(e.target.value)))}
                onKeyDown={(e) => onSliderKey(e, j, shown)}
                aria-valuetext={spoken(j, shown)}
                className="h-6 w-full accent-accent"
              />
            </li>
          )
        })}
      </ul>
      {note && <p className="shrink-0 px-3 py-2 border-t border-line text-xs text-ink-soft">{note}</p>}
    </section>
  )
}
