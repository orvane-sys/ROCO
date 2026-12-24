import { RING_CAPACITY } from './fieldRing.ts'
import { MAPPING_LIMITS, readJoints } from './mapping.ts'
import { makeDecoder, type Decoder } from './messageDecoder.ts'
import { parsePath, readNumber, summarise } from './messageTree.ts'
import { DecodeError, type ChannelInfo } from './types.ts'

export interface LiveRecord {
  channelId: number
  receiveNs: bigint
  data: Uint8Array
}

export interface PlotField {
  /** The page's key for the ring, `topic|path`. */
  key: string
  path: string
}

export interface LiveResult {
  /** The newest message of each inspected topic, folded so it is cheap to show and to send. */
  latest: { channelId: number; receiveNs: bigint; value: unknown }[]
  /** Points for the plotted fields since the last result, as time (s) and value pairs. */
  points: { key: string; t: Float64Array; v: Float64Array }[]
  /** The joints of the topic that moves the 3D model, whole (the inspector's lists are folded); null when nothing new came. */
  joints: { channelId: number; receiveNs: bigint; names: string[]; positions: Float64Array } | null
  /** Messages that could not be decoded, once per channel and cause. */
  errors: { channelId: number; code: string; message: string; count: number }[]
  /** Messages decoded since the last result. */
  decoded: number
}

/** A joint the newest message is this much later than is no longer in the topic: whoever sent it has stopped. */
const JOINT_GONE_NS = 5_000_000_000n

type Slot = { decoder: Decoder } | { error: DecodeError }

/**
 * The live branch of the topic worker, without the worker around it, so it can be run and checked anywhere. It decodes only what the
 * page is showing: a channel that is neither inspected, plotted nor moving the 3D model is skipped, and one that is only inspected is
 * decoded once per batch (its newest message). One decoder is made per channel and kept, and a channel whose schema cannot be read keeps its
 * error instead of trying again for every message. Nothing here evals, and nothing talks to the network.
 */
export class LiveDecoder {
  private channels = new Map<number, ChannelInfo>()
  private slots = new Map<number, Slot>()
  private inspected = new Set<number>()
  private plots = new Map<number, { key: string; steps: (string | number)[] }[]>()
  private newest = new Map<number, { receiveNs: bigint; message: unknown }>()
  private jointChannel: number | null = null
  private joints = new Map<string, { position: number; ns: bigint }>()
  private jointsNs: bigint | null = null
  private pts = new Map<string, { t: number[]; v: number[] }>()
  private errs = new Map<string, { channelId: number; code: string; message: string; count: number }>()
  private decodedCount = 0
  /** Messages skipped because nothing shows their topic. */
  skipped = 0

  setChannels(list: ChannelInfo[]): void {
    const next = new Map(list.map((c) => [c.id, c]))
    for (const [id, old] of this.channels) {
      const now = next.get(id)
      // a channel that changed under the same id (a new schema) must not keep its old decoder
      if (!now || now.schema !== old.schema || now.encoding !== old.encoding || now.schemaEncoding !== old.schemaEncoding) {
        this.slots.delete(id)
        // a message already decoded under the old schema must not reach the page as the new one's
        this.newest.delete(id)
        if (id === this.jointChannel) this.forgetJoints()
      }
      // an id that now names another topic, or none, must not keep the old plot: its fields belong to the old topic's rings.
      // The store sends the plots again after every channel list, so a plot that still applies comes back at once.
      if (!now || now.topic !== old.topic) {
        this.slots.delete(id)
        this.plots.delete(id)
        this.newest.delete(id)
        if (id === this.jointChannel) this.setJoints(null)
      }
    }
    this.channels = next
  }

  setInspect(ids: number[]): void {
    this.inspected = new Set(ids)
    for (const id of [...this.newest.keys()]) if (!this.inspected.has(id)) this.newest.delete(id)
  }

  setPlot(channelId: number, fields: PlotField[]): void {
    const parsed: { key: string; steps: (string | number)[] }[] = []
    for (const f of fields) {
      const steps = parsePath(f.path)
      if (steps) parsed.push({ key: f.key, steps })
    }
    if (parsed.length) this.plots.set(channelId, parsed)
    else this.plots.delete(channelId)
  }

  /** The channel whose joints move the 3D model, or null for none. */
  setJoints(channelId: number | null): void {
    if (channelId === this.jointChannel) return
    this.jointChannel = channelId
    this.forgetJoints()
  }

  /** Forgets every message seen so far: a recording jumped to another time. The topics, what is shown and the compiled decoders stay. */
  reset(): void {
    this.newest.clear()
    this.pts.clear()
    this.errs.clear()
    this.decodedCount = 0
    this.forgetJoints()
  }

  private forgetJoints(): void {
    this.joints.clear()
    this.jointsNs = null
  }

  /**
   * Joins the joints of one message to the ones known: several programs may each send a part of the robot on one topic. The order is
   * the message's when it names every known joint, else new joints go to the end.
   */
  private addJoints(type: string, message: Record<string, unknown>, ns: bigint): void {
    const read = readJoints(type, message)
    if (!read) return
    const now = new Map(read.names.map((n, i) => [n, { position: read.positions[i], ns }]))
    if ([...this.joints.keys()].every((n) => now.has(n))) this.joints = now
    else for (const [n, j] of now) if (this.joints.has(n) || this.joints.size < MAPPING_LIMITS.joints) this.joints.set(n, j)
    this.jointsNs = ns
  }

  private slot(channelId: number): Slot | null {
    let s = this.slots.get(channelId)
    if (s) return s
    const channel = this.channels.get(channelId)
    if (!channel) return null
    try {
      s = { decoder: makeDecoder(channel) }
    } catch (e) {
      s = { error: e instanceof DecodeError ? e : new DecodeError('invalid', 'This topic could not be read.') }
    }
    this.slots.set(channelId, s)
    return s
  }

  private fail(channelId: number, e: unknown): void {
    const err = e instanceof DecodeError ? e : new DecodeError('invalid', 'A message on this topic could not be read.')
    const k = `${channelId}|${err.code}`
    const seen = this.errs.get(k)
    if (seen) seen.count++
    else this.errs.set(k, { channelId, code: err.code, message: err.message, count: 1 })
  }

  /** Decodes what is shown from these messages, which are in time order. */
  push(records: LiveRecord[]): void {
    // the last record of each channel is the one the inspector wants; a plotted channel, and the one that moves the model, need every record
    const lastOf = new Map<number, number>()
    records.forEach((r, i) => lastOf.set(r.channelId, i))
    for (let i = 0; i < records.length; i++) {
      const r = records[i]
      const plot = this.plots.get(r.channelId)
      const inspect = this.inspected.has(r.channelId) && lastOf.get(r.channelId) === i
      const joints = r.channelId === this.jointChannel
      if (!plot && !inspect && !joints) {
        this.skipped++
        continue
      }
      const slot = this.slot(r.channelId)
      if (!slot) {
        this.skipped++
        continue
      }
      if ('error' in slot) {
        this.fail(r.channelId, slot.error)
        continue
      }
      let message: Record<string, unknown>
      try {
        message = slot.decoder(r.data)
      } catch (e) {
        this.fail(r.channelId, e)
        continue
      }
      this.decodedCount++
      if (inspect) this.newest.set(r.channelId, { receiveNs: r.receiveNs, message })
      if (joints) this.addJoints(this.channels.get(r.channelId)?.type ?? '', message, r.receiveNs)
      if (plot) {
        const t = Number(r.receiveNs) / 1e9
        for (const f of plot) {
          const v = readNumber(message, f.steps)
          if (v === null) continue
          let p = this.pts.get(f.key)
          if (!p) this.pts.set(f.key, (p = { t: [], v: [] }))
          p.t.push(t)
          p.v.push(v)
          // a result is sent every 50 ms, so this only happens when one is overdue; keep the newest
          if (p.t.length > RING_CAPACITY) {
            p.t.splice(0, p.t.length - RING_CAPACITY)
            p.v.splice(0, p.v.length - RING_CAPACITY)
          }
        }
      }
    }
  }

  /** What has been decoded since the last flush, or null when there is nothing. */
  flush(): LiveResult | null {
    if (!this.newest.size && !this.pts.size && !this.errs.size && !this.decodedCount) return null
    const ns = this.jointsNs
    if (ns !== null) for (const [n, j] of this.joints) if (ns - j.ns > JOINT_GONE_NS) this.joints.delete(n)
    const result: LiveResult = {
      latest: [...this.newest].map(([channelId, n]) => ({ channelId, receiveNs: n.receiveNs, value: summarise(n.message) })),
      points: [...this.pts].map(([key, p]) => ({ key, t: Float64Array.from(p.t), v: Float64Array.from(p.v) })),
      joints:
        ns === null || this.jointChannel === null
          ? null
          : { channelId: this.jointChannel, receiveNs: ns, names: [...this.joints.keys()], positions: Float64Array.from(this.joints.values(), (j) => j.position) },
      errors: [...this.errs.values()],
      decoded: this.decodedCount,
    }
    this.jointsNs = null
    this.newest.clear()
    this.pts.clear()
    this.errs.clear()
    this.decodedCount = 0
    return result
  }
}
