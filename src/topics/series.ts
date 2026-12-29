// What the plot does with the points of a field before drawing them, and the CSV of what is drawn. Pure: no React, no clock, so the
// checks can run it on numbers worked out by hand.
import type { Window } from './fieldRing.ts'

export const RAD_TO_DEG = 180 / Math.PI
/** Points in the moving average. */
export const AVERAGE_POINTS = 5
export type SeriesMode = 'raw' | 'rate' | 'average'

/**
 * Fields whose name says they are an angle in radians: yaw, roll, pitch, angle, `position[n]` (a joint position in a JointState), or
 * `joints.<name>.q` (a joint of the G1 frame).
 * `position.x` of a pose is a distance, so it is not one. This is only the starting choice: every series has its own switch.
 */
export function isAngleField(path: string): boolean {
  const last = path.replace(/\[\d+\]$/, '')
  const name = last.slice(last.lastIndexOf('.') + 1).toLowerCase()
  if (/^(yaw|roll|pitch|angle)$/.test(name) || /(^|_)(yaw|roll|pitch|angle)$/.test(name)) return true
  return (name === 'position' && /\[\d+\]$/.test(path)) || /^joints\.[^.]+\.q$/.test(path)
}

/** Change per second between each point and the one before it. The first point has no earlier one, and a repeated time is skipped. */
export function derivative(w: Window): Window {
  const t: number[] = []
  const v: number[] = []
  for (let i = 1; i < w.t.length; i++) {
    const dt = w.t[i] - w.t[i - 1]
    if (!(dt > 0)) continue
    t.push(w.t[i])
    v.push((w.v[i] - w.v[i - 1]) / dt)
  }
  return { t: Float64Array.from(t), v: Float64Array.from(v) }
}

/** The mean of each point and the n − 1 before it (fewer at the start of the window). */
export function movingAverage(w: Window, n: number = AVERAGE_POINTS): Window {
  const out = new Float64Array(w.v.length)
  let sum = 0
  for (let i = 0; i < w.v.length; i++) {
    sum += w.v[i]
    if (i >= n) sum -= w.v[i - n]
    out[i] = sum / Math.min(i + 1, n)
  }
  return { t: w.t, v: out }
}

export interface SeriesOptions {
  mode: SeriesMode
  /** The field is in radians and is shown in degrees. */
  degrees: boolean
}

/** The points as drawn: the mode first (on the stored values), then the unit. */
export function applySeries(w: Window, o: SeriesOptions): Window {
  const base = o.mode === 'rate' ? derivative(w) : o.mode === 'average' ? movingAverage(w) : w
  if (!o.degrees) return base
  return { t: base.t, v: base.v.map((x) => x * RAD_TO_DEG) }
}

/** The unit as words for the title and the column header: 'deg', 'deg/s', '/s' (per second, in the field's own unit), or '' when it has none to name. */
export function seriesUnit(o: SeriesOptions): string {
  if (o.mode === 'rate') return o.degrees ? 'deg/s' : '/s'
  return o.degrees ? 'deg' : ''
}

/** `topic path`, then how it is drawn and in what unit, e.g. `/joint_states position[3], rate of change, deg/s`. */
export function seriesTitle(topic: string, path: string, o: SeriesOptions): string {
  const how = o.mode === 'rate' ? 'rate of change' : o.mode === 'average' ? `average of ${AVERAGE_POINTS}` : ''
  return [`${topic} ${path}`, how, seriesUnit(o)].filter(Boolean).join(', ')
}

export interface Extent {
  min: number
  max: number
  last: number
}

export function extent(v: Float64Array): Extent | null {
  if (v.length === 0) return null
  let min = Infinity
  let max = -Infinity
  for (let i = 0; i < v.length; i++) {
    if (v[i] < min) min = v[i]
    if (v[i] > max) max = v[i]
  }
  return { min, max, last: v[v.length - 1] }
}

/** A header cell: quoted when it holds a comma, quote or line break, and made harmless to a spreadsheet when it starts like a formula. */
export function csvText(s: string): string {
  let c = s.replace(/[\r\n]+/g, ' ')
  if (/^[=+\-@\t]/.test(c)) c = `'${c}`
  return /[",]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c
}

export interface CsvColumn {
  name: string
  points: Window
}

/** Most rows one export writes (the rings hold 4096 points each, so this is never reached by a plotted field). */
export const CSV_MAX_ROWS = 300000

/**
 * One row per time that any column has a point at, oldest first: `t` (the receive time in seconds), `t_rel_s` (seconds since
 * `relativeTo`), then one column per series. A cell is empty where that series has no point at that time.
 */
export function seriesCsv(columns: CsvColumn[], relativeTo: number): string {
  const times = new Set<number>()
  for (const c of columns) for (const t of c.points.t) times.add(t)
  const rows = [...times].sort((a, b) => a - b).slice(0, CSV_MAX_ROWS)
  const at = columns.map(() => 0)
  const lines = [['t', 't_rel_s', ...columns.map((c) => csvText(c.name))].join(',')]
  for (const t of rows) {
    const cells = [t.toFixed(6), (t - relativeTo).toFixed(4)]
    columns.forEach((c, k) => {
      while (at[k] < c.points.t.length && c.points.t[at[k]] < t) at[k]++
      cells.push(at[k] < c.points.t.length && c.points.t[at[k]] === t ? String(c.points.v[at[k]]) : '')
    })
    lines.push(cells.join(','))
  }
  return lines.join('\n') + '\n'
}
