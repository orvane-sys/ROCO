import type { SourceRecord } from './source.ts'

export const PENDING = {
  /** Messages kept per subscription while the worker is busy. A 1000 Hz subscription sends about 20 in a 20 ms batch. */
  perSubscription: 512,
  /** Bytes kept in all. */
  bytes: 32 * 1024 * 1024,
}

/**
 * The messages the worker has not taken yet. It is bounded twice, per subscription and in bytes: when a bound is passed, the
 * subscription's oldest message goes, so the newest stays unless one message per subscription is already over the byte bound, and the loss is counted per subscription. Nothing queues without
 * limit while the worker is busy, and the loss is never silent.
 */
export class PendingRecords {
  private bySub = new Map<number, SourceRecord[]>()
  private held = 0
  /** Messages dropped before the worker took them, per subscription, over the session. */
  readonly droppedByPage = new Map<number, number>()

  get size(): number {
    let n = 0
    for (const list of this.bySub.values()) n += list.length
    return n
  }

  /** The bytes held. */
  get bytes(): number {
    return this.held
  }

  private drop(subscription: number, list: SourceRecord[]): void {
    const old = list.shift()
    if (!old) return
    this.held -= old.payload.length
    this.droppedByPage.set(subscription, (this.droppedByPage.get(subscription) ?? 0) + 1)
  }

  put(record: SourceRecord): void {
    let list = this.bySub.get(record.subscription)
    if (!list) this.bySub.set(record.subscription, (list = []))
    list.push(record)
    this.held += record.payload.length
    while (list.length > PENDING.perSubscription) this.drop(record.subscription, list)
    // over the byte bound: the oldest of the subscription that holds the most goes first, so each subscription keeps its newest message
    while (this.held > PENDING.bytes) {
      let worst: [number, SourceRecord[]] | null = null
      for (const [id, l] of this.bySub) if (l.length > 1 && (!worst || l.length > worst[1].length)) worst = [id, l]
      if (!worst) {
        // every subscription holds one message and the bound is still passed (64 subscriptions of 16 MB each): the largest goes
        for (const [id, l] of this.bySub) if (l.length > 0 && (!worst || l[0].payload.length > worst[1][0].payload.length)) worst = [id, l]
        if (!worst) break
      }
      this.drop(worst[0], worst[1])
    }
  }

  /** Everything waiting, in the order it came for each subscription, and leaves nothing behind. */
  take(): SourceRecord[] {
    const out: SourceRecord[] = []
    for (const list of this.bySub.values()) out.push(...list)
    this.bySub.clear()
    this.held = 0
    out.sort((a, b) => (a.receiveNs < b.receiveNs ? -1 : a.receiveNs > b.receiveNs ? 1 : 0))
    return out
  }

  /** Forget everything, counts included: the subscription ids of a new connection start again from 1. */
  clear(): void {
    this.bySub.clear()
    this.held = 0
    this.droppedByPage.clear()
  }

  /** Forget a subscription: its waiting messages, and its count. */
  forget(subscription: number): void {
    const list = this.bySub.get(subscription)
    if (list) for (const r of list) this.held -= r.payload.length
    this.bySub.delete(subscription)
    this.droppedByPage.delete(subscription)
  }
}
