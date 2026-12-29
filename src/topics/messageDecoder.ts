import { parse } from '@foxglove/rosmsg'
import { MessageReader } from '@foxglove/rosmsg2-serialization'
import { G1_ENCODING, decodeG1Frame } from './g1Frame.ts'
import { DecodeError, LIMITS, type ChannelInfo } from './types.ts'

/** One parsed type, as `@foxglove/rosmsg` returns it (taken from `parse`, so ROCO needs no direct dependency on the definitions package). */
export type MessageDefinition = ReturnType<typeof parse>[number]

export type Decoder = (bytes: Uint8Array) => Record<string, unknown>

/**
 * Parses a ROS 2 schema under ROCO's limits. Nesting is a property of the schema, not of the data, so it is measured here once:
 * a schema that nests deeper than the limit, or that contains itself, is refused before any message is read. Each type is measured
 * once (its height is remembered), so a schema whose types each use the next one twice costs one visit per type, not 2^n.
 */
export function parseSchema(channel: Pick<ChannelInfo, 'schema' | 'schemaEncoding' | 'encoding'>): MessageDefinition[] {
  if (channel.encoding !== 'cdr' || channel.schemaEncoding !== 'ros2msg') {
    throw new DecodeError('encoding', `This topic uses ${channel.encoding || 'an unknown encoding'} with ${channel.schemaEncoding || 'no schema'}; the workbench reads cdr with ros2msg.`)
  }
  if (channel.schema.length > LIMITS.schemaText) throw new DecodeError('too-large', 'The message definition is larger than ROCO reads.')
  let defs: MessageDefinition[]
  try {
    defs = parse(channel.schema, { ros2: true })
  } catch (e) {
    throw new DecodeError('schema', `The message definition could not be read: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (defs.length === 0 || defs.length > LIMITS.definitions) throw new DecodeError('schema', 'The message definition has no types, or too many.')
  const byName = new Map(defs.map((d) => [d.name ?? '', d]))
  const root = defs.find((d) => d.name == null) ?? defs[0]
  const tooDeep = () => new DecodeError('depth', `The message type nests deeper than ${LIMITS.depth} levels.`)
  const height = new Map<string, number>() // levels of nesting below a finished type, itself included
  const open = new Set<string>() // the types on the way down from the root
  const walk = (def: MessageDefinition, name: string, depth: number): number => {
    if (depth > LIMITS.depth) throw tooDeep()
    open.add(name)
    let tallest = 0
    for (const f of def.definitions) {
      if (f.isConstant === true || f.isComplex !== true) continue
      if (open.has(f.type)) throw new DecodeError('depth', `The message type ${f.type} contains itself.`)
      const known = height.get(f.type)
      if (known !== undefined) {
        if (depth + known > LIMITS.depth) throw tooDeep()
        tallest = Math.max(tallest, known)
        continue
      }
      const next = byName.get(f.type)
      if (!next) throw new DecodeError('schema', `The message definition uses ${f.type}, which it does not define.`)
      tallest = Math.max(tallest, walk(next, f.type, depth + 1))
    }
    open.delete(name)
    height.set(name, tallest + 1)
    return tallest + 1
  }
  walk(root, root.name ?? '', 1)
  return defs
}

/**
 * Builds the decoder for one channel. Throws a DecodeError for an encoding or schema it cannot read; the decoder it returns throws
 * one for a record that is too large, cut short, or malformed. The library bounds-checks every length against the bytes it has, so
 * a lying length ends in an error and not in a big allocation (checked in scripts/check-topics.mjs).
 */
export function makeDecoder(channel: Pick<ChannelInfo, 'schema' | 'schemaEncoding' | 'encoding'>): Decoder {
  if (channel.encoding === G1_ENCODING) return decodeG1Frame
  const reader = new MessageReader(parseSchema(channel))
  return (bytes) => {
    if (bytes.byteLength > LIMITS.record) throw new DecodeError('too-large', 'This message is larger than ROCO reads (16 MB).')
    try {
      return reader.readMessage<Record<string, unknown>>(bytes)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      // What @foxglove/cdr and the DataView throw for a record that ends too soon: a RangeError (read past the end, a list longer than the
      // bytes), "Invalid CDR data size" (under the 4-byte header) and "outside the data range" (a seek). Anything else is a malformed record.
      if (e instanceof RangeError || /^Invalid CDR data size|outside the data range/.test(message)) throw new DecodeError('truncated', 'The message is shorter than its definition says.')
      throw new DecodeError('invalid', `The message could not be read: ${message}`)
    }
  }
}
