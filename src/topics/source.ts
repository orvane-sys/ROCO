import type { ChannelInfo } from './types.ts'
import type { SubscriptionStats } from './wire.ts'

/**
 * Where the topic list stands.
 * - `idle`: nothing opened (the sample is playing, or the surface is closed).
 * - `connecting`: the socket is opening, or the bridge's first message has not come.
 * - `ready`: the handshake is done and topics are listed.
 * - `unsupported`: the bridge is a v1 bridge. The socket was closed, so it holds no client slot.
 * - `reconnecting`: the socket was lost; it will try again.
 */
export type SourceState = 'idle' | 'connecting' | 'ready' | 'unsupported' | 'reconnecting'

/** One message from a bridge, with the channel it belongs to. The payload is the page's own copy. */
export interface SourceRecord {
  subscription: number
  channelId: number
  receiveNs: bigint
  payload: Uint8Array
}

export interface SourceEvents {
  state(state: SourceState, note?: string): void
  /** The whole current topic list, after every advertise and unadvertise. */
  channels(list: ChannelInfo[]): void
  /** The first G1 frame (subscription id 0) of this connection, as its own copy. Later ones come as records of channel 0, while that topic is shown. */
  g1Frame?(frame: Uint8Array): void
  records(records: SourceRecord[]): void
  stats(rates: Map<number, number>, subscriptions: Map<number, SubscriptionStats & { topic: string }>): void
  /** How old the data is when it reaches the page, in ms, about once a second (dataDelay.ts). */
  delay?(ms: number): void
  /** A plain-words line for the user. Never a pop-up. */
  note(text: string): void
}

/** What the workbench needs from a live source. A bridge is one; a recording read in the worker is the other, and has no socket. */
export interface TopicSource {
  open(): void
  close(): void
  /** Show a topic by name. A name the bridge has not advertised yet is subscribed when it appears. */
  want(topic: string, maxHz?: number): void
  unwant(topic: string): void
}
