/** The speeds of a recording's playback, the same as the G1 replay's. */
export const SPEEDS: readonly number[] = [0.25, 0.5, 1, 2, 4, 8]
/** The most wall time one step may cover. A hidden tab, or a decoder that is busy for longer, slows playback instead of making it jump. */
export const MAX_STEP_MS = 250

export interface ClockState {
  positionNs: bigint
  speed: number
  /** The wall time the position belongs to, or null when the clock was just started: the next step then only sets it. */
  lastMs: number | null
}

/**
 * Moves the position by the wall time since the last step, times the speed, and never past `limitNs`. Time the limit cut off is not lost:
 * the next step catches up, as far as MAX_STEP_MS allows.
 */
export function advance(s: ClockState, wallMs: number, limitNs: bigint): ClockState {
  if (s.lastMs === null) return { ...s, lastMs: wallMs }
  const stepMs = Math.min(MAX_STEP_MS, Math.max(0, wallMs - s.lastMs))
  const to = s.positionNs + BigInt(Math.round(stepMs * s.speed * 1e6))
  if (to <= limitNs) return { ...s, positionNs: to, lastMs: wallMs }
  if (limitNs <= s.positionNs) return { ...s, lastMs: wallMs - stepMs }
  const usedMs = Number(limitNs - s.positionNs) / 1e6 / s.speed
  return { ...s, positionNs: limitNs, lastMs: wallMs - (stepMs - usedMs) }
}
