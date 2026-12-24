// A fake protocol-v2 bridge for the checks. It plays the bridge's side of docs/protocol-v2.md closely enough to test the page:
// hello (with or without `protocols`), welcome, advertise, subscribe bookkeeping with the protocol's error codes, RCB2 batches, the
// v1 text messages and a G1 frame on id 0. It writes its batches with its own encoder (not the page's), so a mistake that the page's
// reader and writer would share cannot hide. It records every frame the page sends, and `badFrames()` lists any that is not one of
// the five message types the page may send.
//
// Two ways to reach it: `memorySocket(fake)` is a stand-in WebSocket for Node checks; `attachRoute(fake, ws)` serves one from
// Playwright's `page.routeWebSocket`.

export const ALLOWED = ['hello', 'subscribe', 'unsubscribe', 'fetchAsset', 'replay_control']

/** An RCB2 batch: tag, record count, then per record [u32 length][u32 subscription][u64 receive ns][payload], little-endian. */
export function encodeBatch(records) {
  let size = 8
  for (const r of records) size += 16 + r.payload.length
  const out = Buffer.alloc(size)
  out.write('RCB2', 0, 'ascii')
  out.writeUInt32LE(records.length, 4)
  let at = 8
  for (const r of records) {
    out.writeUInt32LE(r.payload.length, at)
    out.writeUInt32LE(r.sub, at + 4)
    out.writeBigUInt64LE(BigInt(r.ns ?? 0), at + 8)
    Buffer.from(r.payload.buffer, r.payload.byteOffset, r.payload.length).copy(out, at + 16)
    at += 16 + r.payload.length
  }
  return out
}

/** A 2092-byte frame that looks like the G1's: the tick is a u32 at offset 12. */
export function g1Frame(tick) {
  const f = Buffer.alloc(2092)
  f.writeUInt32LE(tick, 12)
  return f
}

export class FakeV2Bridge {
  /**
   * @param {{ protocols?: number[], channels?: object[], maxSubscriptions?: number, helloExtra?: object }} o
   * `protocols` left out makes a v0.1.x bridge (its hello has no list); channels are `{id, topic, type, schema, ...}`.
   */
  constructor(o = {}) {
    this.protocols = o.protocols
    this.channels = new Map((o.channels ?? []).map((c) => [c.id, c]))
    this.maxSubscriptions = o.maxSubscriptions ?? 64
    /** More fields for the hello, so the page's own (v1) socket takes this for a real read-only bridge (the page ignores a hello without `limits`). */
    this.helloExtra = o.helloExtra
    /** `welcome: false`: lists protocol 2 and then answers a hello with nothing. `refuse: true`: answers it with error unsupported_protocol. */
    this.welcome = o.welcome !== false
    this.refuse = o.refuse === true
    /** Every connection the page opened, in order. */
    this.clients = []
    /** The addresses it used. */
    this.urls = []
  }

  /** The page connected: say hello. */
  attach(transport, url = '') {
    const client = { transport, url, frames: [], subs: new Map(), closed: false, welcomed: false }
    this.clients.push(client)
    this.urls.push(url)
    const hello = { type: 'hello', protocol: 1, readOnly: true, session: 'fake', ...this.helloExtra }
    if (this.protocols) hello.protocols = this.protocols
    this.text(client, hello)
    return client
  }

  text(client, obj) {
    if (!client.closed) client.transport.send(JSON.stringify(obj))
  }

  binary(client, buf) {
    if (!client.closed) client.transport.send(buf)
  }

  error(client, code, message = code) {
    this.text(client, { type: 'error', code, message })
  }

  advertise(list, only) {
    for (const c of list) this.channels.set(c.id, c)
    for (const c of this.v2clients(only)) this.text(c, { type: 'advertise', channels: list.map(wireChannel) })
  }

  unadvertise(ids, only) {
    for (const id of ids) this.channels.delete(id)
    for (const c of this.v2clients(only)) this.text(c, { type: 'unadvertise', ids })
  }

  stats(client, channels, subscriptions) {
    this.text(client, { type: 'stats', channels, subscriptions })
  }

  /** One batch to one client. `records` are `{sub, ns, payload}`. */
  sendBatch(client, records) {
    this.binary(client, encodeBatch(records))
  }

  /** One message of a topic, to every client that subscribed to it. */
  publish(topic, payload, ns = 0n) {
    const channel = [...this.channels.values()].find((c) => c.topic === topic)
    if (!channel) return 0
    let n = 0
    for (const c of this.clients) {
      for (const [id, s] of c.subs) {
        if (s.channel === channel.id) {
          this.sendBatch(c, [{ sub: id, ns, payload }])
          n++
        }
      }
    }
    return n
  }

  v2clients(only) {
    return (only ? [only] : this.clients).filter((c) => c.welcomed && !c.closed)
  }

  /** A frame from the page. */
  receive(client, data) {
    const isText = typeof data === 'string'
    const frame = { binary: !isText, text: isText ? data : null, json: null, type: null }
    if (isText) {
      try {
        frame.json = JSON.parse(data)
        frame.type = frame.json?.type ?? null
      } catch {
        frame.json = null
      }
    }
    client.frames.push(frame)
    const m = frame.json
    if (!m || typeof m !== 'object') return this.error(client, 'bad_request')
    if (m.type === 'hello') {
      if (this.refuse || m.protocol !== 2 || !this.protocols?.includes(2)) return this.error(client, 'unsupported_protocol')
      if (!this.welcome) return
      client.welcomed = true
      this.text(client, { type: 'welcome', protocol: 2, limits: { subscriptions: this.maxSubscriptions, clientMessage: 4096 } })
      this.text(client, { type: 'advertise', channels: [...this.channels.values()].map(wireChannel) })
    } else if (m.type === 'subscribe') {
      for (const s of m.subscriptions ?? []) {
        if (!this.channels.has(s.channel)) this.error(client, 'unknown_channel')
        else if (client.subs.has(s.id)) this.error(client, 'duplicate_subscription')
        else if (client.subs.size >= this.maxSubscriptions) this.error(client, 'too_many_subscriptions')
        else if (!(s.maxHz >= 0.1 && s.maxHz <= 1000)) this.error(client, 'rate_limit')
        else client.subs.set(s.id, { channel: s.channel, maxHz: s.maxHz })
      }
    } else if (m.type === 'unsubscribe') {
      for (const id of m.ids ?? []) client.subs.delete(id)
    } else if (!ALLOWED.includes(m.type)) {
      this.error(client, 'unknown_type')
    }
  }

  closed(client) {
    client.closed = true
  }

  /** Every frame the page sent whose type is not one of the five (or that is not JSON text). Empty when the page behaves. */
  badFrames() {
    return this.clients.flatMap((c) => c.frames).filter((f) => f.binary || !ALLOWED.includes(f.type))
  }

  allFrames() {
    return this.clients.flatMap((c) => c.frames)
  }
}

/** A channel as the bridge writes it in `advertise`. */
function wireChannel(c) {
  return { id: c.id, topic: c.topic, type: c.type, encoding: 'cdr', schemaEncoding: 'ros2msg', schema: c.schema, rateHz: c.rateHz ?? 0, qos: { reliability: 'reliable', durability: 'volatile' }, ...c.extra }
}

/** A stand-in WebSocket for Node checks. Messages cross a macrotask, as on a network. `createSocket` is for BridgeV2Source. */
export function memorySocket(fake) {
  return (url) => {
    const sock = {
      binaryType: 'blob',
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      readyState: 0,
      sent: [],
      send(data) {
        sock.sent.push(data)
        setTimeout(() => client && !client.closed && fake.receive(client, data), 0)
      },
      close() {
        if (sock.readyState === 3) return
        sock.readyState = 3
        if (client) fake.closed(client)
      },
      /** The bridge drops the connection. */
      drop() {
        if (sock.readyState === 3) return
        sock.readyState = 3
        if (client) fake.closed(client)
        setTimeout(() => sock.onclose?.({}), 0)
      },
    }
    const transport = {
      send(data) {
        setTimeout(() => {
          if (sock.readyState === 3) return
          const payload = typeof data === 'string' ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
          sock.onmessage?.({ data: payload })
        }, 0)
      },
    }
    let client = null
    setTimeout(() => {
      sock.readyState = 1
      client = fake.attach(transport, url)
      sock.onopen?.({})
    }, 0)
    ;(fake.sockets ??= []).push(sock)
    return sock
  }
}

/** Serves one page connection from `page.routeWebSocket`. */
export function attachRoute(fake, ws) {
  const client = fake.attach({ send: (d) => ws.send(d), close: () => ws.close() }, ws.url())
  ws.onMessage((m) => fake.receive(client, m))
  ws.onClose(() => fake.closed(client))
  return client
}
