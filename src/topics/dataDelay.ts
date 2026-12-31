// How old the data is when it reaches the page. On a link that is too slow the messages wait in the sockets' buffers: they keep coming
// without a gap, seconds late. The bridge stamps each message with its own clock, which can differ from this computer's by hours, so
// the shortest way a message ever took on this connection counts as no delay, and the others are measured against it.

/** From here on the page says that the data is late. */
export const LATE_MS = 1000
/** The two clocks never run at quite the same speed: the shortest way may grow by this much per ms (1.8 s an hour). */
const DRIFT = 0.0005
/**
 * On a link that keeps the order a message cannot be later than the one before it by more than the time between them. More than this on
 * top is a message of a slow sender that waited in the bridge, or, when the next one says the same, the bridge's clock was set back.
 */
const STEP_MS = 500
/** With no message for this long there is nothing to judge. */
const FORGET_MS = 10_000

export class DataDelay {
  /** Page clock minus bridge clock for the message that came quickest, ms. */
  private base: number | null = null
  private baseAt = 0
  /** The freshest message since the last `read`. */
  private best: number | null = null
  private last: { best: number; atMs: number } | null = null
  /** How far the bridge's clock was set back in all, ms. */
  private setBack = 0
  /** The last message of each subscription. Not of the connection: the bridge lets the topics take turns, so an older one may follow a newer one. */
  private before = new Map<number, { way: number; atMs: number; jumped: boolean }>()
  private value = 0

  /** The first bytes of a message are here. For a large one this is long before its last part, so it tells the way, not the delay. */
  began(receiveNs: bigint, nowMs: number): void {
    this.learn(this.way(receiveNs, nowMs), nowMs)
  }

  private way(receiveNs: bigint, nowMs: number): number {
    return nowMs - Number(receiveNs / 1000n) / 1000 - this.setBack
  }

  private learn(way: number, nowMs: number): void {
    if (this.base !== null) this.base += DRIFT * Math.max(0, nowMs - this.baseAt)
    if (this.base === null || way < this.base) this.base = way
    this.baseAt = nowMs
  }

  /** A whole message is here. One that the bridge had received before `sinceMs`, when the page asked for the topic, was kept there (latched): it is old on purpose. */
  came(subscription: number, receiveNs: bigint, nowMs: number, sinceMs: number): void {
    let way = this.way(receiveNs, nowMs)
    const before = this.before.get(subscription)
    if (before && way - before.way > nowMs - before.atMs + STEP_MS) {
      if (!before.jumped) {
        before.jumped = true
        return
      }
      this.setBack += way - before.way
      way = before.way
    }
    this.before.set(subscription, { way, atMs: nowMs, jumped: false })
    this.learn(way, nowMs)
    const delay = way - (this.base as number)
    if (nowMs - delay < sinceMs) return
    if (this.best === null || delay < this.best) this.best = delay
  }

  /** The subscription ended. */
  forget(subscription: number): void {
    this.before.delete(subscription)
  }

  /** How late the data comes, in ms; asked about once a second. The shorter of the last two answers, so one late burst says nothing. */
  read(nowMs: number): number {
    if (this.best === null) {
      if (this.last && nowMs - this.last.atMs > FORGET_MS) {
        this.last = null
        this.value = 0
      }
      return this.value
    }
    const best = this.best
    this.best = null
    this.value = Math.min(best, this.last?.best ?? 0)
    this.last = { best, atMs: nowMs }
    return this.value
  }
}

const STEPS_S = [60, 30, 20, 10, 5, 3, 2, 1]
/** "over 5 s", in steps, so that the sentence does not change every second; '' when the data is not late. */
export function lateText(delayMs: number): string {
  const s = STEPS_S.find((x) => delayMs >= x * 1000)
  return s === undefined ? '' : `over ${s} s`
}
