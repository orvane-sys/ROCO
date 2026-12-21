import { LIMITS } from './types.ts'

/** A list too long to show whole: its length, range and first items. Typed arrays and plain lists fold the same way. */
export interface Folded {
  kind: 'folded'
  count: number
  min?: number
  max?: number
  first: unknown[]
}

export const FOLD_OVER = 32
const FIRST = 8
const MAX_DEPTH = 40

const isTyped = (v: unknown): v is ArrayLike<number | bigint> & { length: number } => ArrayBuffer.isView(v) && !(v instanceof DataView)

/** A copy of a decoded message that is cheap to show: lists over 32 items become a Folded, depth is bounded. */
export function summarise(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return '…'
  if (isTyped(value) || Array.isArray(value)) {
    const list = value as ArrayLike<unknown>
    if (list.length <= FOLD_OVER) return Array.from({ length: list.length }, (_, i) => summarise(list[i], depth + 1))
    const folded: Folded = { kind: 'folded', count: list.length, first: Array.from({ length: FIRST }, (_, i) => summarise(list[i], depth + 1)) }
    if (isTyped(value) || typeof list[0] === 'number') {
      let min = Infinity
      let max = -Infinity
      for (let i = 0; i < list.length; i++) {
        const n = Number(list[i])
        if (n < min) min = n
        if (n > max) max = n
      }
      folded.min = min
      folded.max = max
    }
    return folded
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    // defineProperty, not `out[k] =`: a field named __proto__ would otherwise become the copy's prototype
    for (const [k, v] of Object.entries(value)) Object.defineProperty(out, k, { value: summarise(v, depth + 1), enumerable: true, writable: true, configurable: true })
    return out
  }
  return value
}

export interface Leaf {
  path: string
  value: number
}

/** The numbers in a decoded message that can be plotted, with their paths. Lists over 32 items are not listed (pick one by path). */
export function numericFields(value: unknown, max: number = LIMITS.leaves): Leaf[] {
  const out: Leaf[] = []
  const walk = (v: unknown, path: string, depth: number): void => {
    if (out.length >= max || depth > MAX_DEPTH) return
    if (typeof v === 'number' || typeof v === 'bigint') {
      out.push({ path, value: Number(v) })
    } else if (typeof v === 'boolean') {
      out.push({ path, value: v ? 1 : 0 })
    } else if (isTyped(v) || Array.isArray(v)) {
      const list = v as ArrayLike<unknown>
      if (list.length > FOLD_OVER) return
      for (let i = 0; i < list.length; i++) walk(list[i], `${path}[${i}]`, depth + 1)
    } else if (v !== null && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k, depth + 1)
    }
  }
  walk(value, '', 0)
  return out
}

/** A path split into steps: `a.b[3].c` → ['a','b',3,'c']. Null for anything that is not a plain path. */
export function parsePath(path: string): (string | number)[] | null {
  if (path.length === 0 || path.length > 256) return null
  const steps: (string | number)[] = []
  const re = /([A-Za-z_][A-Za-z0-9_]*)|\[(\d{1,6})\]|(\.)/y
  let at = 0
  let needName = true
  while (at < path.length) {
    re.lastIndex = at
    const m = re.exec(path)
    if (!m) return null
    if (m[1] !== undefined) {
      if (!needName) return null
      steps.push(m[1])
      needName = false
    } else if (m[2] !== undefined) {
      if (needName) return null
      steps.push(Number(m[2]))
    } else {
      if (needName) return null
      needName = true
    }
    at = re.lastIndex
  }
  return needName ? null : steps
}

/** The number at a path in a decoded message, or null when the path does not lead to one. Own properties only. */
export function readNumber(message: unknown, steps: (string | number)[]): number | null {
  let v: unknown = message
  for (const s of steps) {
    if (v === null || typeof v !== 'object') return null
    if (typeof s === 'string') {
      if (!Object.hasOwn(v, s)) return null
      v = (v as Record<string, unknown>)[s]
    } else {
      if (!(isTyped(v) || Array.isArray(v)) || s >= (v as ArrayLike<unknown>).length) return null
      v = (v as ArrayLike<unknown>)[s]
    }
  }
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'bigint') return Number(v)
  if (typeof v === 'boolean') return v ? 1 : 0
  return null
}

/** The command that shows this topic in a ROS 2 terminal. A name with anything unusual in it is quoted, so a pasted line cannot run more than the echo. */
export function echoCommand(topic: string): string {
  const safe = /^[A-Za-z0-9_/.~-]+$/.test(topic) ? topic : `'${topic.replace(/'/g, `'\\''`)}'`
  return `ros2 topic echo ${safe}`
}

/** One value as text for the inspector: numbers to 6 significant digits, long text cut, 64-bit integers whole. */
export function formatValue(v: unknown): string {
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : Number.isFinite(v) ? String(Number(v.toPrecision(6))) : String(v)
  if (typeof v === 'bigint') return v.toString()
  if (typeof v === 'string') return v.length > 200 ? JSON.stringify(v.slice(0, 200)) + '…' : JSON.stringify(v)
  if (typeof v === 'boolean' || v === null || v === undefined) return String(v)
  return '…'
}
