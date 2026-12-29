/** Samples kept per plotted field. Memory per field is fixed: 4096 × 16 bytes. */
export const RING_CAPACITY = 4096
/** At most this many plotted fields at once. */
export const MAX_FIELDS = 64
/** Topics faster than 200 Hz keep one point per 5 ms. */
export const MIN_GAP_S = 0.005
/** Messages of different senders of one topic can change places on the way, mostly by less than 0.3 s, by more with many senders on a slow link. A point up to this much older is left out. */
export const LATE_S = 5

export interface Window {
  t: Float64Array
  v: Float64Array
}

/** A fixed-size ring of (time, value) points for one plotted field. Time is in seconds and never goes backwards in it. */
export class FieldRing {
  readonly capacity: number
  private t: Float64Array
  private v: Float64Array
  private head = 0
  private size = 0
  private last = -Infinity
  /** Points left out because they came less than 5 ms after the one before, or were a little older than it. */
  decimated = 0

  constructor(capacity = RING_CAPACITY) {
    this.capacity = capacity
    this.t = new Float64Array(capacity)
    this.v = new Float64Array(capacity)
  }

  get length(): number {
    return this.size
  }

  push(t: number, v: number): boolean {
    if (!Number.isFinite(t) || !Number.isFinite(v)) return false
    if (t < this.last - LATE_S) this.clear() // the bridge's clock was set back, or a very late message: start again rather than draw a line backwards
    if (t - this.last < MIN_GAP_S) {
      this.decimated++
      return false
    }
    this.t[this.head] = t
    this.v[this.head] = v
    this.head = (this.head + 1) % this.capacity
    if (this.size < this.capacity) this.size++
    this.last = t
    return true
  }

  /** Time of the newest point, or -Infinity when empty. */
  get newest(): number {
    return this.size ? this.last : -Infinity
  }

  /** Time of the oldest point still held, or Infinity when empty. */
  get oldest(): number {
    return this.size ? this.t[(this.head - this.size + this.capacity) % this.capacity] : Infinity
  }

  clear(): void {
    this.head = 0
    this.size = 0
    this.last = -Infinity
  }

  /** The points from t0 to t1 (both included), oldest first, as new arrays. */
  window(t0: number, t1: number): Window {
    const times: number[] = []
    const values: number[] = []
    const start = (this.head - this.size + this.capacity) % this.capacity
    for (let i = 0; i < this.size; i++) {
      const k = (start + i) % this.capacity
      if (this.t[k] >= t0 && this.t[k] <= t1) {
        times.push(this.t[k])
        values.push(this.v[k])
      }
    }
    return { t: Float64Array.from(times), v: Float64Array.from(values) }
  }
}

/** The rings of the plotted fields, keyed by `topic|path`, at most 64. */
export class FieldRings {
  private rings = new Map<string, FieldRing>()

  /** The ring for a field, made on first use. Null when 64 fields are already plotted. */
  get(key: string): FieldRing | null {
    let ring = this.rings.get(key)
    if (!ring) {
      if (this.rings.size >= MAX_FIELDS) return null
      ring = new FieldRing()
      this.rings.set(key, ring)
    }
    return ring
  }

  /** The ring of a field that is plotted, or null. Unlike `get` it never makes one: a late result for a removed field must not bring it back. */
  peek(key: string): FieldRing | null {
    return this.rings.get(key) ?? null
  }

  remove(key: string): void {
    this.rings.delete(key)
  }

  keys(): string[] {
    return [...this.rings.keys()]
  }
}
