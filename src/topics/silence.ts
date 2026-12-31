/** Both kinds of bridge send `stats` every second, so nothing at all for this long means that the bridge or the link is gone. */
export const BRIDGE_SILENT_MS = 3000
/** A look that comes this long after the last one was held up itself: the page was busy or the computer slept, and messages may wait unread. */
const LATE_LOOK_MS = 1500

/** Whether a bridge has gone silent. `heard` is called for every frame, a part of a large message too; `silent` is asked by a timer. */
export class BridgeSilence {
  private heardMs: number
  private lookedMs: number

  constructor(nowMs: number) {
    this.heardMs = this.lookedMs = nowMs
  }

  heard(nowMs: number): void {
    this.heardMs = nowMs
  }

  silent(nowMs: number): boolean {
    if (nowMs - this.lookedMs > LATE_LOOK_MS) this.heardMs = nowMs
    this.lookedMs = nowMs
    return nowMs - this.heardMs > BRIDGE_SILENT_MS
  }
}
