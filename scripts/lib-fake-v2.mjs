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

/** The RCP2 parts of one message: tag, [u32 subscription][u64 receive ns][u32 whole length][u32 offset], then at most 64 KB. */
export function encodeParts({ sub, ns, payload }) {
  const parts = []
  for (let at = 0; at < payload.length; at += 65536) {
    const head = Buffer.alloc(24)
    head.write('RCP2', 0, 'ascii')
    head.writeUInt32LE(sub, 4)
    head.writeBigUInt64LE(BigInt(ns ?? 0), 8)
    head.writeUInt32LE(payload.length, 16)
    head.writeUInt32LE(at, 20)
    parts.push(Buffer.concat([head, payload.subarray(at, at + 65536)]))
  }
  return parts
}

/** Unitree's checksum: CRC-32 (0x04c11db7, highest bit first) over the little-endian words before the last one. */
function crcOf(f) {
  let crc = 0xffffffff
  for (let at = 0; at < f.length - 4; at += 4) {
    crc = (crc ^ f.readUInt32LE(at)) >>> 0
    for (let b = 0; b < 32; b++) crc = (crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1) >>> 0
  }
  return crc
}

/** What motor `i` of a fake G1 frame says. Every value is a whole number of quarters, so a 32-bit float keeps it. */
export const g1Motor = (i, k = 0) => ({ q: i / 4 + k, dq: -i / 2, tau_est: 2 * i + 1, temperature: 30 + i })

/**
 * A G1 frame (LowState_, 2092 bytes) written with its own offsets, not the page's: `mode` is the robot type (5: 29 joints, 4: 23), `k` is
 * added to every angle, `base` is the position in the reserve words (none: a robot that does not know it).
 */
export function g1Frame(tick, { mode = 5, k = 0, base } = {}) {
  const f = Buffer.alloc(2092)
  f.writeUInt8(mode, 9)
  f.writeUInt32LE(tick, 12)
  ;[1, 0.25, 0.5, 0.75, 1.25, 1.5, 1.75, 2.25, 2.5, 9.75, 0.125, -0.25, 3].forEach((v, i) => f.writeFloatLE(v, 16 + 4 * i)) // quaternion, gyro, accelerometer, roll pitch yaw
  f.writeInt16LE(41, 68)
  for (let i = 0; i < 35; i++) {
    const at = 72 + 56 * i
    const m = g1Motor(i, k)
    f.writeUInt8(1, at)
    f.writeFloatLE(m.q, at + 4)
    f.writeFloatLE(m.dq, at + 8)
    f.writeFloatLE(m.tau_est, at + 16)
    f.writeInt16LE(m.temperature, at + 20)
    f.writeInt16LE(m.temperature - 3, at + 22)
  }
  base?.forEach((v, i) => f.writeFloatLE(v, 2072 + 4 * i))
  f.writeUInt32LE(crcOf(f), 2088)
  return f
}

export class FakeV2Bridge {
  /**
   * @param {{ protocols?: number[], channels?: object[], maxSubscriptions?: number, helloExtra?: object }} o
   * `protocols` left out makes a v0.1.x bridge (its hello has no list); channels are `{id, topic, type, schema, rateHz, ...}`: the rate is
   * told as the real bridges do, in `stats` and only to a page that subscribed. `ros2: {...}` makes a ROS 2 bridge, with these fields in its hello.
   */
  constructor(o = {}) {
    this.ros2 = o.ros2
    this.protocols = o.ros2 ? [2] : o.protocols
    /** The bridge hangs: its connections stay open and nothing comes from it. */
    this.quiet = false
    this.timer = null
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
    const client = { transport, url, frames: [], subs: new Map(), closed: false, welcomed: false, greeted: false, stats: null }
    this.clients.push(client)
    this.urls.push(url)
    if (!this.timer) {
      this.timer = setInterval(() => this.everySecond(), 1000)
      this.timer.unref()
    }
    this.greet(client)
    return client
  }

  /** The hello is the first message of a connection, also of one that was opened while the bridge hung: such a bridge sends it when it goes on. */
  greet(client) {
    if (this.quiet) return
    client.greeted = true
    this.text(client, this.hello())
  }

  hello() {
    if (this.ros2) return { type: 'hello', protocol: 2, protocols: [2], bridge: 'roco_ros2', readOnly: true, source: 'ros2', domain: 7, distro: 'humble', rmw: 'rmw_cyclonedds_cpp', path: 'native', session: { id: 'fake', startedAt: 1 }, ...this.ros2 }
    const hello = { type: 'hello', protocol: 1, readOnly: true, session: 'fake', ...this.helloExtra }
    if (this.protocols) hello.protocols = this.protocols
    return hello
  }

  /** What the real bridges send every second: `stats` to every v2 client, and from a ROS 2 bridge an empty one to the others too. */
  everySecond() {
    for (const c of this.clients) {
      if (c.closed) continue
      if (!c.greeted) {
        this.greet(c)
        continue
      }
      if (!c.welcomed) {
        if (this.ros2) this.text(c, { type: 'stats', channels: [], subscriptions: [] })
        continue
      }
      if (c.stats) {
        this.text(c, c.stats)
        continue
      }
      const subs = [...c.subs].map(([id, s]) => ({ id, channel: this.channels.get(s.channel), sent: s.sent }))
      this.text(c, {
        type: 'stats',
        channels: subs.filter((s) => s.channel).map((s) => ({ id: s.channel.id, rateHz: s.channel.rateHz ?? 0 })),
        subscriptions: subs.map((s) => ({ id: s.id, forwarded: s.sent, droppedByRate: 0, droppedByBytes: 0, droppedByLag: 0, oversize: 0 })),
      })
    }
  }

  text(client, obj) {
    if (!client.closed && !this.quiet) client.transport.send(JSON.stringify(obj))
  }

  binary(client, buf) {
    if (!client.closed && !this.quiet) client.transport.send(buf)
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

  /** Tells one client these `stats`, now and from now on every second. */
  stats(client, channels, subscriptions) {
    client.stats = { type: 'stats', channels, subscriptions }
    this.text(client, client.stats)
  }

  /** One batch to one client. `records` are `{sub, ns, payload}`. */
  sendBatch(client, records) {
    this.binary(client, encodeBatch(records))
  }

  /** One message of a subscription as the bridge sends it: over 64 KB in parts. */
  send(client, record) {
    if (record.payload.length > 65536) for (const part of encodeParts(record)) this.binary(client, part)
    else this.sendBatch(client, [record])
  }

  /** One message of a topic, to every client that subscribed to it. */
  publish(topic, payload, ns = 0n) {
    const channel = [...this.channels.values()].find((c) => c.topic === topic)
    if (!channel) return 0
    let n = 0
    for (const c of this.clients) {
      for (const [id, s] of c.subs) {
        if (s.channel === channel.id) {
          this.send(c, { sub: id, ns, payload })
          s.sent++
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
    if (this.ros2 && !client.welcomed && m?.type !== 'hello') return // a ROS 2 bridge does not answer who has not said the v2 hello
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
        else if (client.subs.has(s.id) || [...client.subs.values()].some((o) => o.channel === s.channel)) this.error(client, 'duplicate_subscription')
        else if (client.subs.size >= this.maxSubscriptions) this.error(client, 'too_many_subscriptions')
        else if (!(s.maxHz >= 0.1 && s.maxHz <= 1000)) this.error(client, 'rate_limit')
        else client.subs.set(s.id, { channel: s.channel, maxHz: s.maxHz, sent: 0 })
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

/** A channel as the bridges write it in `advertise`: without a rate. */
function wireChannel(c) {
  return { id: c.id, topic: c.topic, type: c.type, encoding: 'cdr', schemaEncoding: 'ros2msg', schema: c.schema, qos: { reliability: 'reliable', durability: 'volatile' }, ...c.extra }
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
