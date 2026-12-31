/** What the workbench knows about one topic, whatever the source (a bridge, or a recording). */
export interface ChannelInfo {
  /** Unique within one source. Id 0 of a bridge is the G1 frame (g1Frame.ts). */
  id: number
  topic: string
  /** The message type, for example `sensor_msgs/msg/JointState`. */
  type: string
  /** The schema text, for `ros2msg` the concatenated `.msg` definitions. */
  schema: string
  /** For example `ros2msg`. */
  schemaEncoding: string
  /** For example `cdr`. */
  encoding: string
  rateHz?: number
  /** How many publishers the topic has, when the source knows it. */
  publishers?: number
  /** Why the bridge has no schema for the type, for example a package that is not installed. */
  schemaError?: string
}

/** A path into a decoded message: `pose.pose.position.x`, `position[3]`, `poses[].position.x`. */
export type FieldPath = string

export type DecodeErrorCode = 'encoding' | 'schema' | 'too-large' | 'depth' | 'truncated' | 'invalid'

/** Why a message cannot be shown. The panel turns this into a note, never a pop-up. */
export class DecodeError extends Error {
  code: DecodeErrorCode
  constructor(code: DecodeErrorCode, message: string) {
    super(message)
    this.name = 'DecodeError'
    this.code = code
  }
}

/** Hard limits for decoding. Each is tested by a negative case in scripts/check-topics.mjs. */
export const LIMITS = {
  /** One record (a bridge frame or an MCAP message). Matches docs/protocol-v2.md. */
  record: 16 * 1024 * 1024,
  /** The schema text of one channel. */
  schemaText: 256 * 1024,
  /** Message definitions in one schema. */
  definitions: 512,
  /** Nesting depth of a message type. */
  depth: 32,
  /** Entries one channel adds to the field search. */
  fieldsPerChannel: 2000,
  /** Fields looked at while listing one channel's fields, counted whether or not they are numbers, so a hostile schema cannot make the walk run for long. */
  fieldVisits: 20000,
  /** Entries in the field search overall. */
  fieldsTotal: 50000,
  /** Plottable leaves taken from one decoded message. */
  leaves: 512,
}
