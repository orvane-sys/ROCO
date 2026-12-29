import { G1_ENCODING, g1Fields } from './g1Frame.ts'
import { parseSchema, type MessageDefinition } from './messageDecoder.ts'
import { LIMITS, type ChannelInfo } from './types.ts'

export interface FieldEntry {
  topic: string
  type: string
  /** `position[3]`, `pose.pose.position.x`, or `position[]` / `poses[].x` when the list length is only known from a message. */
  path: string
  /** The field's own type, for example `float64`. */
  fieldType: string
  /** True when the path holds a `[]` that must be given an index before it can be plotted. */
  dynamic: boolean
}

const NUMERIC = new Set(['bool', 'int8', 'uint8', 'int16', 'uint16', 'int32', 'uint32', 'int64', 'uint64', 'float32', 'float64'])

/** The numeric fields of one channel's schema, from the definition alone. Fixed lists up to 32 are spelled out; other lists use `[]`. */
export function channelFields(channel: ChannelInfo, perChannel: number = LIMITS.fieldsPerChannel): FieldEntry[] {
  if (channel.encoding === G1_ENCODING) return g1Fields(channel).slice(0, perChannel).map((f) => ({ topic: channel.topic, type: channel.type, ...f, dynamic: false }))
  let defs: MessageDefinition[]
  try {
    defs = parseSchema(channel)
  } catch {
    return []
  }
  const byName = new Map(defs.map((d) => [d.name ?? '', d]))
  const root = defs.find((d) => d.name == null) ?? defs[0]
  const out: FieldEntry[] = []
  let budget = LIMITS.fieldVisits // a schema can reach the same type by many paths; stop after this many looks, whatever they find
  const walk = (def: MessageDefinition, prefix: string, dynamic: boolean): void => {
    for (const f of def.definitions) {
      if (out.length >= perChannel || --budget < 0) return
      if (f.isConstant === true) continue
      const base = prefix ? `${prefix}.${f.name}` : f.name
      const place = (path: string, dyn: boolean): void => {
        if (--budget < 0) return
        if (f.isComplex === true) {
          const next = byName.get(f.type)
          if (next) walk(next, path, dyn)
        } else if (NUMERIC.has(f.type) && out.length < perChannel) {
          out.push({ topic: channel.topic, type: channel.type, path, fieldType: f.type, dynamic: dyn })
        }
      }
      if (f.isArray === true) {
        if (f.arrayLength !== undefined && f.arrayLength <= 32) for (let i = 0; i < f.arrayLength; i++) place(`${base}[${i}]`, dynamic)
        else place(`${base}[]`, true)
      } else place(base, dynamic)
    }
  }
  walk(root, '', false)
  return out
}

/** The search index over every advertised topic, capped at 50 000 entries in all. */
export function buildFieldIndex(channels: ChannelInfo[]): FieldEntry[] {
  const out: FieldEntry[] = []
  for (const c of channels) {
    if (out.length >= LIMITS.fieldsTotal) break
    out.push(...channelFields(c, Math.min(LIMITS.fieldsPerChannel, LIMITS.fieldsTotal - out.length)))
  }
  return out
}

/** Entries whose topic and path contain every word of the query, any case. Names that match whole words come first, then shorter paths. */
export function searchFields(index: FieldEntry[], query: string, limit = 50): FieldEntry[] {
  const words = query.toLowerCase().split(/[\s./_[\]-]+/).filter(Boolean)
  if (words.length === 0) return []
  const scored: [number, FieldEntry][] = []
  for (const e of index) {
    const hay = `${e.topic} ${e.path}`.toLowerCase()
    if (!words.every((w) => hay.includes(w))) continue
    const parts = new Set(hay.split(/[\s./_[\]-]+/))
    const whole = words.filter((w) => parts.has(w)).length
    scored.push([whole * 1000 - e.path.length - e.topic.length / 100, e])
  }
  scored.sort((a, b) => b[0] - a[0])
  return scored.slice(0, limit).map(([, e]) => e)
}
