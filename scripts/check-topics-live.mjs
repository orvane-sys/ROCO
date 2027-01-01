// Checks the workbench's live side (protocol v2): the wire layer, the bounded queue, the decoder, and the bridge client with the
// store, against a fake v2 bridge (scripts/lib-fake-v2.mjs). The fake writes its batches with its own encoder, so a mistake that the
// page's reader and writer would share cannot hide. Every limit has a negative case, and the page's read-only promise is checked on
// every frame the fake received: only hello, subscribe, unsubscribe, fetchAsset and replay_control may ever arrive.
//
//   node scripts/check-topics-live.mjs            (the Node layer; the browser layer follows in the same file)
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'
import { FakeV2Bridge, encodeBatch, encodeParts, g1Frame, g1Motor, memorySocket } from './lib-fake-v2.mjs'

const root = new URL('..', import.meta.url)
let passed = 0
let failed = 0
function check(ok, what) {
  if (ok) passed++
  else {
    failed++
    console.error('FAIL: ' + what)
  }
}
const throwsCode = (fn, code) => {
  try {
    fn()
  } catch (e) {
    return e?.code === code
  }
  return false
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(pred, ms = 3000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (pred()) return true
    await sleep(5)
  }
  return pred()
}

// --- bundle the page's modules ----------------------------------------------------------------------------------------------
// check-topics-live-mutants.mjs breaks one line of the page's source at a time (TOPICS_MUTANT) and expects this script to fail
const mutant = process.env.TOPICS_MUTANT ? JSON.parse(process.env.TOPICS_MUTANT) : null
const mutate = mutant
  ? [
      {
        name: 'mutant',
        transform(code, id) {
          if (!id.replaceAll('\\', '/').endsWith(mutant.file)) return null
          if (!code.includes(mutant.from)) throw new Error('the mutant does not apply: ' + mutant.from)
          return code.replace(mutant.from, mutant.to)
        },
      },
    ]
  : []
const b = await rolldown({ input: fileURLToPath(new URL('scripts/topics-harness.ts', root)), logLevel: 'silent', transform: { define: { 'import.meta.env.BASE_URL': '"/"' } }, plugins: mutate })
const { output } = await b.generate({ format: 'esm' })
await b.close()
const T = await import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'))
/** One module with all it imports, as the browser gets it. */
const bundle = async (input) => {
  const bb = await rolldown({ input: fileURLToPath(new URL(input, root)), logLevel: 'silent', transform: { define: { 'import.meta.env.BASE_URL': '"/"' } }, plugins: mutate })
  const code = (await bb.generate({ format: 'esm' })).output[0].code
  await bb.close()
  return code
}

const SCHEMA = T.FIXTURE_SCHEMA // float64 x
const X = (x) => T.encode(SCHEMA, { x })
const chan = (id, topic, over = {}) => ({ id, topic, type: 'check/X', schema: SCHEMA, schemaEncoding: 'ros2msg', encoding: 'cdr', ...over })
const NS = (s) => BigInt(Math.round(s * 1e9))
// a topic that can move the 3D model
const JS_SCHEMA = 'string[] name\nfloat64[] position\nfloat64[] velocity\nfloat64[] effort\n'
const joints = (name, position) => T.encode(JS_SCHEMA, { name, position: Float64Array.from(position), velocity: new Float64Array(0), effort: new Float64Array(0) })
const jsChan = (id, topic, over = {}) => ({ id, topic, type: 'sensor_msgs/msg/JointState', schema: JS_SCHEMA, schemaEncoding: 'ros2msg', encoding: 'cdr', ...over })

// --- 1. wire: what the page may send ----------------------------------------------------------------------------------------
for (const type of ['hello', 'subscribe', 'unsubscribe', 'fetchAsset', 'replay_control']) {
  check(typeof T.encodeClientMessage({ type }) === 'string', `the page may send ${type}`)
}
for (const type of ['publish', 'call_service', 'advertise', 'set_parameters', 'goal', 'Subscribe', 'subscribe ', '', 'toString', '__proto__', 'constructor']) {
  check(throwsCode(() => T.encodeClientMessage({ type }), 'forbidden-type'), `the page may not send "${type}"`)
}
check(throwsCode(() => T.encodeClientMessage({}), 'forbidden-type'), 'a message with no type is refused')
check(throwsCode(() => T.encodeClientMessage({ type: 7 }), 'forbidden-type'), 'a numeric type is refused')
check(throwsCode(() => T.encodeClientMessage({ type: 'subscribe', pad: 'x'.repeat(4100) }), 'too-long'), 'a message over 4096 bytes is refused')
check(T.encodeClientMessage({ type: 'subscribe', pad: 'x'.repeat(4000) }).length <= 4096, 'one under 4096 passes')
check(throwsCode(() => T.encodeClientMessage({ type: 'subscribe', pad: 'é'.repeat(2100) }), 'too-long'), 'the limit counts bytes, not characters')

check(T.clampHz(0) === 0.1 && T.clampHz(5000) === 1000 && T.clampHz(25) === 25 && T.clampHz(NaN) === 50 && T.clampHz(-3) === 0.1, 'clampHz holds 0.1 to 1000 and defaults NaN to 50')
{
  const entries = Array.from({ length: 200 }, (_, i) => ({ id: i + 1, channel: 1000000 + i, maxHz: 50 }))
  const msgs = T.subscribeMessages(entries)
  check(msgs.length > 1 && msgs.every((m) => new TextEncoder().encode(m).length <= 4096), 'a long subscribe list is split under 4096 bytes')
  const back = msgs.flatMap((m) => JSON.parse(m).subscriptions)
  check(back.length === 200 && back.every((s, i) => s.id === i + 1 && s.channel === 1000000 + i), 'the split keeps every entry, in order')
  check(T.subscribeMessages([]).length === 0, 'no entries, no message')
  check(JSON.parse(T.subscribeMessages([{ id: 1, channel: 3, maxHz: 99999 }])[0]).subscriptions[0].maxHz === 1000, 'a rate is clamped before it is sent')
  check(JSON.parse(T.helloMessage()).protocol === 2 && JSON.parse(T.unsubscribeMessage([4, 5])).ids.length === 2, 'hello and unsubscribe are made')
}

// --- 2. wire: the batch, read against the fake's own writer -----------------------------------------------------------------
{
  const recs = [
    { sub: 0, ns: 5n, payload: g1Frame(9) },
    { sub: 3, ns: 123456789012345678n, payload: Uint8Array.of(1, 2, 3, 4, 5) },
    { sub: 4294967295, ns: 0n, payload: new Uint8Array(0) },
  ]
  const enc = encodeBatch(recs)
  const parsed = T.parseBatch(new Uint8Array(enc.buffer, enc.byteOffset, enc.length))
  check(parsed.records.length === 3 && parsed.oversize.length === 0, 'a batch of 3 is read as 3')
  check(parsed.records[0].subscription === 0 && parsed.records[0].payload.length === 2092 && new DataView(parsed.records[0].payload.buffer, parsed.records[0].payload.byteOffset).getUint32(12, true) === 9, 'the G1 record keeps its tick')
  check(parsed.records[1].receiveNs === 123456789012345678n && parsed.records[1].payload.join() === '1,2,3,4,5', 'a 64-bit time and a payload survive')
  check(parsed.records[2].subscription === 4294967295 && parsed.records[2].payload.length === 0, 'the largest id and an empty payload survive')
  check(parsed.records[1].payload.buffer === enc.buffer || parsed.records[1].payload.buffer.byteLength >= 5, 'payloads are views, not copies')
}
{
  const head = (count, ...more) => {
    const b = Buffer.alloc(8 + more.length)
    b.write('RCB2', 0, 'ascii')
    b.writeUInt32LE(count, 4)
    Buffer.from(more).copy(b, 8)
    return new Uint8Array(b)
  }
  const t0 = Date.now()
  check(throwsCode(() => T.parseBatch(head(0xffffffff)), 'bad-batch'), 'a count of 4 billion on an empty batch is refused')
  check(throwsCode(() => T.parseBatch(head(0xffffffff, ...new Array(64).fill(0))), 'bad-batch'), 'a count that the bytes cannot hold is refused')
  check(Date.now() - t0 < 200, 'a lying count is refused at once, not after a loop')
  check(T.parseBatch(head(0)).records.length === 0, 'an empty batch is valid')
  check(throwsCode(() => T.parseBatch(head(0, 0)), 'bad-batch'), 'bytes after the last record are refused')
  check(throwsCode(() => T.parseBatch(Uint8Array.of(0x52, 0x43, 0x42)), 'bad-batch'), 'a 3-byte frame is refused')
  check(throwsCode(() => T.parseBatch(new Uint8Array(40)), 'bad-batch'), 'a frame without the tag is refused')
  const good = encodeBatch([{ sub: 1, ns: 1n, payload: Uint8Array.of(1, 2, 3, 4) }])
  const lying = Buffer.from(good)
  lying.writeUInt32LE(5, 8)
  check(throwsCode(() => T.parseBatch(new Uint8Array(lying)), 'bad-batch'), 'a record longer than the bytes is refused')
  const short = Buffer.from(good).subarray(0, good.length - 1)
  check(throwsCode(() => T.parseBatch(new Uint8Array(short)), 'bad-batch'), 'a batch cut short is refused')
  const twoOneHeader = Buffer.concat([Buffer.from(good), Buffer.alloc(8)])
  twoOneHeader.writeUInt32LE(2, 4)
  check(throwsCode(() => T.parseBatch(new Uint8Array(twoOneHeader)), 'bad-batch'), 'a second record that has no room for its header is refused')
  check(T.isBatch(new Uint8Array(good)) && !T.isBatch(new Uint8Array(2092)) && !T.isBatch(new Uint8Array(0)), 'isBatch tells a batch by its tag, not by its length')
}
{
  const big = encodeBatch([
    { sub: 7, ns: 1n, payload: new Uint8Array(16 * 1024 * 1024 + 1) },
    { sub: 8, ns: 2n, payload: Uint8Array.of(9) },
  ])
  const p = T.parseBatch(new Uint8Array(big.buffer, big.byteOffset, big.length))
  check(p.oversize.length === 1 && p.oversize[0].subscription === 7 && p.records.length === 1 && p.records[0].subscription === 8, 'a record over 16 MB is skipped and listed; the next one is kept')
  const exact = encodeBatch([{ sub: 7, ns: 1n, payload: new Uint8Array(16 * 1024 * 1024) }])
  check(T.parseBatch(new Uint8Array(exact.buffer, exact.byteOffset, exact.length)).records.length === 1, 'a record of exactly 16 MB is kept')
}

// 2b. a message over 64 KB in parts, read against the fake's own writer
const noise = (n, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8) * 7 + seed) & 255)
const same = (a, b) => Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.length), Buffer.from(b.buffer, b.byteOffset, b.length)) === 0
const u8 = (buf) => new Uint8Array(buf) // its own buffer, as a socket gives it
{
  const join = (j, parts) => parts.map((p) => j.add(T.parsePart(u8(p)))).filter(Boolean)
  for (const n of [1, 65535, 65536, 65537, 131072, 921600, 16 * 1024 * 1024]) {
    const payload = noise(n)
    const parts = encodeParts({ sub: 7, ns: 123456789012345678n, payload })
    const out = join(new T.PartJoiner(), parts)
    check(out.length === 1 && out[0].subscription === 7 && out[0].receiveNs === 123456789012345678n && same(out[0].payload, payload), `a message of ${n} bytes in ${parts.length} parts comes back byte for byte`)
  }
  const [p0, p1, p2] = encodeParts({ sub: 7, ns: 5n, payload: noise(140000) })
  const change = (part, at, v) => {
    const c = Buffer.from(part)
    c.writeUInt32LE(v, at)
    return c
  }
  const bad = (part, what) => check(throwsCode(() => T.parsePart(u8(part)), 'bad-part'), what)
  bad(p0.subarray(0, 24), 'a part without bytes is refused')
  bad(p0.subarray(0, 23), 'a part cut in its header is refused')
  bad(p0.subarray(0, p0.length - 1), 'a first part one byte short is refused')
  bad(Buffer.concat([p2, Buffer.alloc(1)]), 'a last part one byte long is refused')
  bad(change(p0, 16, 0), 'a whole length of 0 is refused')
  bad(change(p0, 16, 65535), 'a whole length below what the part holds is refused')
  bad(change(p1, 20, 65535), 'an offset that is no multiple of 64 KB is refused')
  bad(change(p1, 20, 0xffff0000), 'an offset past the end is refused')
  bad(encodeBatch([{ sub: 1, ns: 1n, payload: new Uint8Array(40) }]), 'a batch is not a part')
  check(T.isPart(u8(p0)) && !T.isBatch(u8(p0)) && !T.isPart(new Uint8Array(2092)), 'isPart tells a part by its tag')

  const gap = (parts, what) => {
    const j = new T.PartJoiner()
    check(throwsCode(() => join(j, parts), 'bad-part'), `${what} is refused`)
    check(join(j, [p0, p1, p2]).length === 1, `and the next whole message is taken (${what})`)
  }
  gap([p0, p2], 'a missing part')
  gap([p1], 'a message without its beginning')
  gap([p0, p1, p1], 'the same part twice')
  gap([p0, change(p1, 4, 8)], 'a part of another subscription in between')
  gap([p0, change(p1, 8, 6)], 'a part of another message (its time)')
  gap([p0, change(p1, 16, 150000)], 'a whole length that changes')
  const j = new T.PartJoiner()
  check(join(j, [p0, p1, p0, p1, p2]).length === 1, 'a part with offset 0 ends an unfinished message')
  check(throwsCode(() => join(j, [change(p0, 16, 16 * 1024 * 1024 + 1)]), 'oversize'), 'a message of 16 MB + 1 byte is refused at its first part')
  check(join(j, [change(p1, 16, 16 * 1024 * 1024 + 1), p0, p1, p2]).length === 1, 'its other parts are ignored, and the next message is taken')
  join(j, [p0, p1])
  j.forget(8)
  check(join(j, [p2]).length === 1, 'forgetting another subscription changes nothing')
  join(j, [p0, p1])
  j.forget(7)
  check(throwsCode(() => join(j, [p2]), 'bad-part'), 'a forgotten message does not go on')
  // "16 MB" announced again and again must not take 16 MB each time
  const flood = u8(change(p0, 16, 16 * 1024 * 1024))
  const before = process.memoryUsage().arrayBuffers
  const t0 = Date.now()
  for (let i = 0; i < 20000; i++) j.add(T.parsePart(flood))
  check(process.memoryUsage().arrayBuffers - before < 1024 * 1024 && Date.now() - t0 < 2000, 'the first part of a 16 MB message, 20 000 times, holds no memory')
}

// --- 3. wire: what the bridge says in text ----------------------------------------------------------------------------------
{
  const P = T.parseServerMessage
  check(P('not json') === null && P('[1]') === null && P('{"type":5}') === null && P('null') === null && P('') === null, 'text that is not a message is null')
  check(JSON.stringify(P('{"type":"hello","protocol":1}')) === JSON.stringify({ kind: 'hello', protocols: [] }), 'a v1 hello has no protocol list')
  check(P('{"type":"hello","protocols":[1,2,"x",null]}').protocols.join() === '1,2', 'a protocol list keeps its numbers only')
  check(P('{"type":"hello","protocols":' + JSON.stringify(Array.from({ length: 100 }, (_, i) => i)) + '}').protocols.length === 16, 'a protocol list is cut to 16')
  check(P('{"type":"welcome","protocol":2,"limits":{"subscriptions":64,"bad":"x"}}').limits.subscriptions === 64 && !('bad' in P('{"type":"welcome","protocol":2,"limits":{"bad":"x"}}').limits), 'welcome limits keep numbers only')
  const adv = P(JSON.stringify({ type: 'advertise', channels: [{ id: 1, topic: '/a', type: 't', schema: 's', schemaEncoding: 'ros2msg', encoding: 'cdr', rateHz: 10 }, { id: -1, topic: '/neg' }, { id: 2.5, topic: '/frac' }, { id: 3, topic: '' }, { id: 4, topic: '/big', schema: 'x'.repeat(256 * 1024 + 1) }, 'junk', null, { id: 5, topic: '/ok\u0007\u001b', type: 't' }] }))
  check(adv.kind === 'advertise' && adv.channels.map((c) => c.id).join() === '1,5', 'bad channels (negative, fractional, no topic, schema over the limit, junk) are left out')
  check(adv.channels[1].topic === '/ok  ', 'control characters in a topic name are replaced')
  check(adv.channels[0].rateHz === 10 && adv.channels[1].rateHz === undefined, 'a rate is kept only when it is a number')
  check(P('{"type":"advertise","channels":"x"}') === null, 'an advertise without a list is null')
  const many = P(JSON.stringify({ type: 'advertise', channels: Array.from({ length: 12000 }, (_, i) => ({ id: i, topic: '/t' + i })) }))
  check(many.channels.length === 10000, 'a list of 12 000 channels is cut to 10 000')
  check(P('{"type":"unadvertise","ids":[1,"a",-2,3]}').ids.join() === '1,3', 'unadvertise keeps valid ids')
  const st = P('{"type":"stats","channels":[{"id":1,"rateHz":12.5},{"id":-1,"rateHz":3}],"subscriptions":[{"id":1,"forwarded":10,"droppedByRate":2},{"id":"x"}]}')
  check(st.rates.get(1) === 12.5 && st.rates.size === 1 && st.subscriptions.length === 1 && st.subscriptions[0].forwarded === 10 && st.subscriptions[0].oversize === 0, 'stats keep valid entries; a missing count is 0')
  check(P('{"type":"error","code":"unknown_channel","message":"gone"}').code === 'unknown_channel', 'an error is read')
  check(P('{"type":"aux","x":1}').kind === 'other' && P('{"type":"fsm"}').kind === 'other', 'v1 messages are "other"')
  check(P('{"type":"error","message":"' + 'y'.repeat(1000) + '"}').message.length === 300, 'an error message is cut to 300')
  for (const code of ['unknown_channel', 'too_many_subscriptions', 'rate_limit', 'unsupported_protocol', 'unknown_type', 'bad_request', 'forbidden_path', 'x']) check(T.errorNote(code, 'm').length > 0, `an error note for ${code}`)
}

// --- 4. the bounded queue ---------------------------------------------------------------------------------------------------
{
  const rec = (sub, ns, n = 8) => ({ subscription: sub, channelId: sub, receiveNs: BigInt(ns), payload: new Uint8Array(n) })
  const q = new T.PendingRecords()
  for (let i = 0; i < 600; i++) q.put(rec(1, i))
  check(q.size === 512 && q.droppedByPage.get(1) === 88, 'per subscription: 512 kept, 88 of 600 dropped and counted')
  const taken = q.take()
  check(taken[0].receiveNs === 88n && taken[taken.length - 1].receiveNs === 599n, 'the oldest goes, the newest stays')
  check(q.size === 0 && q.bytes === 0, 'take leaves nothing behind')
  q.put(rec(1, 1))
  q.put(rec(2, 0))
  q.put(rec(1, 2))
  check(q.take().map((r) => r.receiveNs).join() === '0,1,2', 'take is in time order across subscriptions')
  const big = new T.PendingRecords()
  for (let i = 0; i < 10; i++) big.put(rec(1, i, 5 * 1024 * 1024))
  check(big.bytes <= 32 * 1024 * 1024 && big.size === 6 && big.droppedByPage.get(1) === 4, 'the byte bound drops the oldest: 10 x 5 MB leaves 6')
  const one = new T.PendingRecords()
  one.put(rec(1, 1, 16 * 1024 * 1024))
  check(one.size === 1 && one.bytes === 16 * 1024 * 1024 && !one.droppedByPage.has(1), 'a single 16 MB message, the most a record can be, is kept')
  const wide = new T.PendingRecords()
  for (let s = 1; s <= 64; s++) wide.put(rec(s, s, 16 * 1024 * 1024))
  check(wide.bytes <= 32 * 1024 * 1024 && wide.size === 2, '64 subscriptions holding one 16 MB message each stay within 32 MB (2 kept)')
  check([...wide.droppedByPage.values()].reduce((a, n) => a + n, 0) === 62, 'and the 62 that went are counted')
  const fair = new T.PendingRecords()
  for (let i = 0; i < 6; i++) fair.put(rec(1, i, 5 * 1024 * 1024))
  fair.put(rec(2, 100, 5 * 1024 * 1024))
  check(fair.droppedByPage.get(1) === 1 && !fair.droppedByPage.has(2), 'the byte bound takes from the subscription that holds the most')
  fair.forget(1)
  check(fair.size === 1 && fair.bytes === 5 * 1024 * 1024 && !fair.droppedByPage.has(1), 'forget removes a subscription and its count')
  fair.clear()
  check(fair.size === 0 && fair.droppedByPage.size === 0, 'clear removes counts too')
}

// --- 5. the live decoder ----------------------------------------------------------------------------------------------------
{
  const rec = (id, ns, x) => ({ channelId: id, receiveNs: NS(ns), data: X(x) })
  const d = new T.LiveDecoder()
  d.setChannels([chan(1, '/a'), chan(2, '/b')])
  d.push([rec(1, 1, 1), rec(1, 2, 2)])
  check(d.flush() === null && d.skipped === 2, 'a topic nothing shows is skipped, counted, and gives no result')
  d.setInspect([1])
  d.push([rec(1, 1, 1), rec(1, 2, 2), rec(1, 3, 3), rec(2, 4, 9)])
  let r = d.flush()
  check(r.decoded === 1 && r.latest.length === 1 && r.latest[0].channelId === 1 && r.latest[0].receiveNs === 3000000000n && JSON.stringify(r.latest[0].value).includes('"x":3'), 'an inspected topic is decoded once per batch: its newest message')
  check(r.points.length === 0 && d.flush() === null, 'no plot, no points; a second flush is empty')
  d.setPlot(1, [{ key: '/a|x', path: 'x' }, { key: '/a|bad', path: '[[' }])
  d.push([rec(1, 1, 1), rec(1, 1.01, 2), rec(1, 1.02, 3)])
  r = d.flush()
  check(r.points.length === 1 && r.points[0].key === '/a|x' && r.points[0].v.join() === '1,2,3' && Math.abs(r.points[0].t[1] - 1.01) < 1e-9, 'a plotted field gets every message, with the receive time in seconds')
  check(r.decoded === 3 && r.latest.length === 1, 'a plotted and inspected topic also gives the newest message')
  d.setPlot(1, [])
  d.setInspect([])
  d.push([rec(1, 5, 5)])
  check(d.flush() === null, 'removing the plot and the inspection stops decoding')
  d.setInspect([1])
  d.push([{ channelId: 1, receiveNs: 1n, data: new Uint8Array(3) }])
  r = d.flush()
  check(r.errors.length === 1 && r.errors[0].count === 1 && r.latest.length === 0, 'a message that cannot be read is an error, not a crash')
  d.setPlot(1, [{ key: 'k', path: 'x' }])
  d.push([{ channelId: 1, receiveNs: 1n, data: new Uint8Array(3) }, { channelId: 1, receiveNs: 2n, data: new Uint8Array(3) }])
  check(d.flush().errors[0].count === 2, 'errors are counted per channel and cause')
  d.setPlot(1, [])
  d.setChannels([chan(1, '/a', { schema: 'float64 y\n' }), chan(2, '/b')])
  d.push([{ channelId: 1, receiveNs: 9n, data: T.encode('float64 y\n', { y: 4 }) }])
  check(JSON.stringify(d.flush().latest[0].value).includes('"y":4'), 'a changed schema under the same id gets a new decoder')
  d.setChannels([chan(1, '/a', { encoding: 'json' })])
  d.push([rec(1, 1, 1)])
  r = d.flush()
  check(r.errors.length === 1 && r.errors[0].code === 'encoding', 'an encoding that is not read is a typed error')
  d.setPlot(1, [{ key: 'k', path: 'x' }])
  d.push([rec(1, 1, 1), rec(1, 2, 1)])
  check(d.flush().errors[0].count === 2, 'the unreadable channel keeps its error and is not rebuilt for every message')
  d.setPlot(1, [])
  d.push([rec(77, 1, 1)])
  check(d.flush() === null, 'a message for a channel nobody listed is skipped')
  // an id that now names another topic must not keep the old topic's plot
  const re = new T.LiveDecoder()
  re.setChannels([chan(1, '/a')])
  re.setPlot(1, [{ key: '/a|x', path: 'x' }])
  re.setChannels([chan(1, '/b')])
  re.push([rec(1, 1, 1), rec(1, 2, 2)])
  check(re.flush() === null, 'an id handed to another topic drops the old plot, so the new topic is not decoded into the old one')
  re.setChannels([chan(1, '/b')])
  re.setPlot(1, [{ key: '/b|x', path: 'x' }])
  re.setChannels([chan(1, '/b')])
  re.push([rec(1, 1, 1)])
  check(re.flush().points[0].key === '/b|x', 'a channel list that changes nothing keeps its plot')
  // a message decoded under the old schema must not reach the page after the schema under the same id and topic changed
  const sc = new T.LiveDecoder()
  sc.setChannels([chan(1, '/a')])
  sc.setInspect([1])
  sc.push([rec(1, 1, 7)])
  sc.setChannels([chan(1, '/a', { schema: 'float64 y\n' })])
  check((sc.flush()?.latest.length ?? 0) === 0, 'a schema that changes under the same id and topic drops the message decoded under the old one')
  sc.push([{ channelId: 1, receiveNs: 5n, data: T.encode('float64 y\n', { y: 2 }) }])
  check(JSON.stringify(sc.flush().latest[0].value).includes('"y":2'), 'and the new schema decodes the next message')
  const cap = new T.LiveDecoder()
  cap.setChannels([chan(1, '/a')])
  cap.setPlot(1, [{ key: 'k', path: 'x' }])
  cap.push(Array.from({ length: 4096 + 50 }, (_, i) => rec(1, i * 0.01, i)))
  const p = cap.flush().points[0]
  check(p.v.length === 4096 && p.v[4095] === 4145, 'a late flush keeps the newest 4096 points')
}

// 5b. the joints that move the 3D model
{
  const js = (id, ns, names, pos) => ({ channelId: id, receiveNs: NS(ns), data: joints(names, pos) })
  const flat = (r) => (r?.joints ? r.joints.names.map((n, i) => `${n}=${r.joints.positions[i]}`).join() : null)
  const d = new T.LiveDecoder()
  d.setChannels([jsChan(1, '/js'), jsChan(2, '/other')])
  d.setInspect([1])
  d.push([js(1, 1, ['a'], [1])])
  check(d.flush().joints === null, 'joints: an inspected topic that moves nothing gives none')
  d.setJoints(1)
  const many = Array.from({ length: 40 }, (_, i) => `j${i}`)
  d.push([js(1, 2, many, many.map((_, i) => i / 10))])
  let r = d.flush()
  check(r.joints.channelId === 1 && r.joints.receiveNs === NS(2) && r.joints.names.join() === many.join() && r.joints.positions.length === 40 && r.joints.positions[39] === 3.9, 'joints: a list of 40 arrives whole, in the message\'s order')
  check(!JSON.stringify(r.latest[0].value, (_, x) => (ArrayBuffer.isView(x) ? Array.from(x) : x)).includes('j39'), 'joints: while the inspector\'s copy of the same list is folded')
  d.push([js(2, 3, ['z'], [9])])
  check(d.flush() === null, 'joints: another topic is still skipped')

  // two programs on one topic, each with a part of the robot
  const two = new T.LiveDecoder()
  two.setChannels([jsChan(1, '/js')])
  two.setJoints(1)
  two.push([js(1, 10, ['arm'], [0.1]), js(1, 10.01, ['leg'], [0.2])])
  r = two.flush()
  check(flat(r) === 'arm=0.1,leg=0.2' && r.decoded === 2 && r.latest.length === 0, 'joints: every message of a batch is read, not only the newest, and parts join up')
  two.push([js(1, 10.02, ['arm'], [0.3])])
  check(flat(two.flush()) === 'arm=0.3,leg=0.2', 'joints: a part changes its own joints and leaves the rest')
  two.push([js(1, 15.01, ['arm'], [0.4])])
  check(flat(two.flush()) === 'arm=0.4,leg=0.2', 'joints: a part that is 5 s old is still kept')
  two.push([js(1, 15.02, ['arm'], [0.5])])
  check(flat(two.flush()) === 'arm=0.5', 'joints: one older than that has gone')
  two.push([js(1, 16, ['leg', 'arm'], [2, 1])])
  check(flat(two.flush()) === 'leg=2,arm=1', 'joints: a message that names every known joint sets the order')
  two.push([{ channelId: 1, receiveNs: NS(17), data: new Uint8Array(3) }])
  r = two.flush()
  check(r.joints === null && r.errors.length === 1, 'joints: a message that cannot be read is an error and moves nothing')
  two.push([js(1, 18, ['leg', 'arm'], [5])])
  check(flat(two.flush()) === 'leg=5,arm=NaN', 'joints: a name with no position has none, and does not keep its old one')
  two.setJoints(null)
  two.push([js(1, 19, ['leg'], [3])])
  check(two.flush() === null && two.skipped === 1, 'joints: with no topic chosen nothing is decoded')

  // the channel under the id changes
  const ch = new T.LiveDecoder()
  ch.setChannels([jsChan(1, '/js')])
  ch.setJoints(1)
  ch.push([js(1, 1, ['old'], [1])])
  ch.setChannels([jsChan(1, '/js', { schema: JS_SCHEMA + 'float64 more\n' })])
  check((ch.flush()?.joints ?? null) === null, 'joints: a new schema under the same id drops the joints read with the old one')
  ch.push([{ channelId: 1, receiveNs: NS(2), data: T.encode(JS_SCHEMA + 'float64 more\n', { name: ['new'], position: Float64Array.of(2), velocity: new Float64Array(0), effort: new Float64Array(0), more: 1 }) }])
  check(flat(ch.flush()) === 'new=2', 'joints: and the topic keeps moving the model with the new schema')
  ch.setChannels([jsChan(1, '/another')])
  ch.push([js(1, 3, ['x'], [1])])
  check(ch.flush() === null, 'joints: an id handed to another topic no longer moves the model')
  const same = new T.LiveDecoder()
  same.setChannels([jsChan(1, '/js')])
  same.setJoints(1)
  same.push([js(1, 1, ['a', 'b'], [1, 2])])
  same.flush()
  same.setChannels([jsChan(1, '/js'), jsChan(2, '/new')])
  same.setJoints(1)
  same.push([js(1, 1.1, ['a'], [3])])
  check(flat(same.flush()) === 'a=3,b=2', 'joints: a new topic in the list, and the same choice sent again, forget nothing')

  // a topic that never stops naming new joints
  const cap = new T.LiveDecoder()
  cap.setChannels([jsChan(1, '/js')])
  cap.setJoints(1)
  for (let i = 0; i < 600; i++) cap.push([js(1, 1 + i / 1000, [`n${i}`], [i])])
  r = cap.flush()
  check(r.joints.names.length === 512 && r.joints.names[511] === 'n511', `joints: at most 512 are kept (${r.joints.names.length})`)
}

// --- 6. the bridge client and the store, against the fake bridge --------------------------------------------------------------
/** A worker that runs the real LiveDecoder on the spot, answering like the real one: an ack right after the records, then a result. */
function fakeWorker(delayMs = 0) {
  const dec = new T.LiveDecoder()
  let epoch = 0
  const w = {
    onmessage: null,
    onerror: null,
    terminated: false,
    seen: [],
    /** The newest plot the worker was given for each channel. */
    plots: new Map(),
    postMessage(msg) {
      w.seen.push(msg.type)
      if (msg.type === 'live-plot') w.plots.set(msg.channelId, msg.fields)
      if (msg.type === 'live-channels') dec.setChannels(msg.channels)
      else if (msg.type === 'live-inspect') dec.setInspect(msg.ids)
      else if (msg.type === 'live-plot') dec.setPlot(msg.channelId, msg.fields)
      else if (msg.type === 'live-joints') dec.setJoints(msg.channelId)
      else if (msg.type === 'live-reset') {
        epoch = msg.epoch
        dec.reset()
      } else if (msg.type === 'live-flush') {
        const result = dec.flush()
        setTimeout(() => !w.terminated && w.onmessage?.({ data: { type: 'live-result', epoch: msg.epoch, result, settled: true } }), delayMs)
      } else if (msg.type === 'live-records') {
        dec.push(msg.records)
        setTimeout(() => {
          if (w.terminated) return
          w.onmessage?.({ data: { type: 'live-ack', epoch } })
          const result = dec.flush()
          if (result) w.onmessage?.({ data: { type: 'live-result', epoch, result, settled: false } })
        }, delayMs)
      }
    },
    terminate() {
      w.terminated = true
    },
  }
  return w
}

const fakes = []
function rig(fakeOptions = {}, extra = {}) {
  const backoff = extra.backoff ?? [10, 10]
  const fake = new FakeV2Bridge({ protocols: [1, 2], channels: [chan(1, '/a'), chan(2, '/b')], ...fakeOptions })
  fakes.push(fake)
  const worker = fakeWorker(extra.workerDelay ?? 0)
  const store = new T.TopicStore({
    bridge: { url: 'ws://bridge.test:8765/?token=abc', createSocket: memorySocket(fake), backoffMs: backoff, helloTimeoutMs: 400, allowed: extra.allowed },
    makeWorker: () => worker,
  })
  return { fake, store, worker, snap: () => store.getSnapshot(), client: () => fake.clients[fake.clients.length - 1] }
}
const frameTypes = (c) => c.frames.map((f) => f.type)

// 6a0. the 65th field is refused, a removed one frees its place, and the snapshot follows
{
  const { store, snap } = rig()
  store.open()
  check(await until(() => snap().state === 'ready'), '64 fields: the bridge is ready')
  store.show('/a')
  const results = Array.from({ length: 65 }, (_, i) => store.plot('/a', `f${i}`))
  check(results.slice(0, 64).every(Boolean) && results[64] === false, 'the 64th field is plotted and the 65th is refused')
  check(await until(() => snap().plotted.length === 64), 'the snapshot lists 64 plotted fields, not 65')
  store.unplot('/a', 'f0')
  check(await until(() => snap().plotted.length === 63), 'removing one is seen by the snapshot')
  check(store.plot('/a', 'f64') === true && store.plot('/a', 'f65') === false, 'its place is free again, once')
  store.dispose()
}

// 6a1. a result that comes back after its field was removed does not bring the field back (it would use up one of the 64 places)
{
  const { fake, store, snap, client } = rig({}, { workerDelay: 80 })
  store.open()
  check(await until(() => snap().state === 'ready'), 'late result: the bridge is ready')
  store.show('/a')
  check(await until(() => client().subs.size === 1), 'late result: subscribed')
  check(store.plot('/a', 'x') === true, 'late result: a field is plotted')
  fake.publish('/a', X(1), NS(10))
  check(await until(() => store.handed >= 1), 'late result: the worker has the message')
  store.unplot('/a', 'x')
  await new Promise((r) => setTimeout(r, 300))
  check(store.rings.keys().length === 0 && snap().plotted.length === 0, `late result: the removed field has no ring again (${store.rings.keys().length} rings)`)
  check(store.rings.peek('/a|x') === null, 'peek never makes a ring')
  store.dispose()
}

// 6a2. the topic that moves the 3D model
{
  const three = [jsChan(1, '/js'), jsChan(2, '/arm'), chan(3, '/x')]
  const { fake, store, worker, snap, client } = rig({ channels: three })
  const at = () => (snap().joints ? `${snap().joints.topic}:${snap().joints.names.map((n, i) => `${n}=${snap().joints.positions[i]}`).join()}` : null)
  store.open()
  check(await until(() => snap().state === 'ready'), 'model topic: the bridge is ready')
  check(snap().jointTopic === null && snap().joints === null, 'model topic: none until one is chosen')
  store.show('/js')
  await until(() => client().subs.size === 1)
  fake.publish('/js', joints(['a'], [1]), NS(1))
  await until(() => snap().latest.has('/js'))
  check(snap().latest.has('/js') && snap().joints === null, 'model topic: a shown topic moves nothing by itself')
  let told = 0
  const off = store.subscribe(() => told++)
  store.mapJoints('/arm')
  check(told === 1 && snap().jointTopic === '/arm' && store.liveState().jointTopic === '/arm', 'model topic: the choice is on the page at once')
  off()
  check(await until(() => client().subs.size === 2) && snap().shown.map((s) => s.topic).join() === '/js,/arm', 'model topic: a topic that was not shown is shown, and subscribed')
  const names = Array.from({ length: 40 }, (_, i) => `j${i}`)
  fake.publish('/arm', joints(names, names.map((_, i) => i)), NS(2))
  check(await until(() => snap().joints?.names.length === 40), 'model topic: its joints arrive, all 40')
  check(snap().joints.topic === '/arm' && snap().joints.receiveNs === NS(2) && snap().joints.positions[39] === 39, 'model topic: with its name, time and positions')
  const kept = snap().joints
  fake.publish('/arm', joints(names, names.map((_, i) => i + 1)), NS(2.1))
  check(await until(() => snap().joints.positions[0] === 1) && snap().joints !== kept && snap().joints.names === kept.names, 'model topic: a new message is a new sample with the same list of names')
  fake.publish('/js', joints(['a'], [2]), NS(3))
  await sleep(120)
  check(snap().joints.topic === '/arm' && snap().joints.names.length === 40, 'model topic: another joint topic does not mix in')

  store.mapJoints('/js')
  check(snap().jointTopic === '/js' && snap().joints === null, 'model topic: choosing another drops the old joints at once')
  fake.publish('/js', joints(['a'], [3]), NS(4))
  check(await until(() => at() === '/js:a=3'), 'model topic: and the new one takes over')
  const before = worker.seen.length
  store.mapJoints('/js')
  check(worker.seen.length === before && at() === '/js:a=3', 'model topic: choosing the same one again does nothing')

  // the topic goes and comes back, with another type
  fake.unadvertise([1])
  check(await until(() => snap().shown.find((s) => s.topic === '/js')?.gone) && snap().joints === null && snap().jointTopic === '/js', 'model topic: when it leaves the list its joints go and the choice stays')
  fake.advertise([jsChan(1, '/js')])
  await until(() => snap().shown.find((s) => s.topic === '/js')?.gone === false)
  fake.publish('/js', joints(['a'], [4]), NS(5))
  check(await until(() => at() === '/js:a=4'), 'model topic: it comes back and moves the model again')
  fake.advertise([jsChan(1, '/js', { type: 'check/X', schema: SCHEMA })])
  check(await until(() => snap().notes.some((n) => /\/js changed type/.test(n))) && snap().joints === null, 'model topic: a new type drops the joints')
  fake.publish('/js', X(1), NS(6))
  await sleep(120)
  check(snap().joints === null && snap().state === 'ready', 'model topic: a type with no joints in it moves nothing')
  fake.advertise([jsChan(1, '/js')])
  await until(() => snap().channels.find((c) => c.topic === '/js')?.type === 'sensor_msgs/msg/JointState')
  fake.publish('/js', joints(['a'], [5]), NS(7))
  check(await until(() => at() === '/js:a=5'), 'model topic: the old type again, and it moves again')

  // a lost connection
  fake.sockets[fake.sockets.length - 1].drop()
  check(await until(() => snap().joints === null), 'model topic: a lost connection drops the joints')
  check(await until(() => fake.clients.length === 2 && client().subs.size === 2 && snap().state === 'ready') && snap().jointTopic === '/js', 'model topic: the choice is still there after the reconnect')
  fake.publish('/js', joints(['b'], [6]), NS(8))
  check(await until(() => at() === '/js:b=6'), 'model topic: and it moves the model, without the joints of the old connection')

  store.mapJoints(null)
  check(snap().jointTopic === null && snap().joints === null && snap().shown.length === 2, 'model topic: none again; the topic stays shown')
  fake.publish('/js', joints(['b'], [7]), NS(9))
  await sleep(120)
  check(snap().joints === null, 'model topic: with none chosen, messages move nothing')
  store.mapJoints('/js')
  fake.publish('/js', joints(['b'], [8]), NS(10))
  await until(() => snap().joints !== null)
  store.hide('/js')
  check(await until(() => snap().jointTopic === null) && snap().joints === null, 'model topic: hiding it ends the choice')
  check(fake.badFrames().length === 0, 'model topic: the page sent only allowed messages')
  store.mapJoints('/arm')
  fake.publish('/arm', joints(['c'], [1]), NS(11))
  await until(() => snap().joints !== null)
  store.close()
  check(await until(() => snap().state === 'idle') && snap().joints === null, 'model topic: closing the workbench drops the joints')
  worker.terminated = false // the rig hands out one fake worker; a real page makes a new one
  store.open()
  await until(() => snap().state === 'ready' && client().subs.size === 1)
  fake.publish('/arm', joints(['c'], [2]), NS(12))
  check(await until(() => at() === '/arm:c=2'), 'model topic: opened again, the choice still moves the model')
  worker.onerror?.({ message: 'Uncaught Error: check' })
  check(await until(() => /decoder stopped/.test(snap().decoderStopped)) && snap().joints === null, 'model topic: a decoder that died leaves no joints behind')
  store.dispose()
}
// the store and a saved layout with a model panel
{
  const { store, snap, client } = rig({ channels: [jsChan(1, '/js'), chan(2, '/b')] })
  store.open()
  await until(() => snap().state === 'ready')
  store.mapJoints('/js')
  await until(() => client().subs.size === 1)
  const layout = T.layoutFromState({ ...store.liveState(), windowS: 10, opts: {}, inspected: null }, 'robot', 'n', () => ({ mode: 'raw', degrees: false }))
  check(layout.panels.some((p) => p.kind === 'model' && p.topic === '/js'), 'a layout keeps the topic that moves the model')
  store.mapJoints(null)
  store.hide('/js')
  await until(() => snap().shown.length === 0)
  const did = T.applyLayout(store, layout)
  if (did.model !== store.liveState().jointTopic) store.mapJoints(did.model) // the page does this step itself
  check(did.model === '/js' && store.liveState().jointTopic === '/js' && (await until(() => client().subs.size === 1)), 'and applying it chooses the topic again')
  store.dispose()
}

// 6a. a v1 bridge: nothing is sent, the socket is closed, and nothing comes back
{
  const { fake, store, snap } = rig({ protocols: undefined })
  store.open()
  check(await until(() => snap().state === 'unsupported'), 'a bridge without protocols: state unsupported')
  check(fake.allFrames().length === 0, 'a v1 bridge gets no frame from the second socket, not even a hello')
  check(fake.clients[0].closed === true, 'the second socket to a v1 bridge is closed')
  check(/protocol 1 only/.test(snap().stateNote ?? ''), 'the user is told why, in words')
  fake.text(fake.clients[0], { type: 'aux', x: 1 })
  fake.binary(fake.clients[0], g1Frame(5))
  await sleep(120)
  check(fake.clients.length === 1, 'no reconnect after unsupported')
  check(snap().g1 === null && snap().notes.length === 0 && snap().channels.length === 0, 'a v1 bridge shows no topics, no G1 frame, no note')
  store.dispose()
}
{
  const { fake, store, snap } = rig({ protocols: [1] })
  store.open()
  check(await until(() => snap().state === 'unsupported') && fake.allFrames().length === 0, 'a bridge that lists only protocol 1: unsupported, nothing sent')
  store.dispose()
}
// 6b. a v2 bridge, end to end
{
  const { fake, store, worker, snap, client } = rig({}, { backoff: [200] })
  store.open()
  check(await until(() => snap().state === 'ready' && snap().channels.length === 2), 'v2: ready, with the two topics listed')
  check(frameTypes(client())[0] === 'hello' && client().frames[0].json.protocol === 2, 'the first frame is hello with protocol 2')
  check(snap().channels.map((c) => c.topic).join() === '/a,/b', 'topics are sorted by name')
  check(fake.urls[0] === 'ws://bridge.test:8765/?token=abc', 'the second socket uses the same address, token included')
  check(client().subs.size === 0, 'nothing is subscribed until the user shows a topic')

  // v1 text after the handshake is not for this view
  fake.text(client(), { type: 'aux', a: 1 })
  fake.text(client(), { type: 'fsm', s: 'x' })
  fake.text(client(), { type: 'timeline', t: [] })
  // the G1 frame on id 0
  fake.binary(client(), encodeBatch([{ sub: 0, ns: 1n, payload: g1Frame(777) }]))
  fake.binary(client(), encodeBatch([{ sub: 0, ns: 2n, payload: g1Frame(778) }]))
  check(await until(() => snap().g1?.tick === 777), 'the first G1 frame on subscription 0 is seen, with its tick')
  await sleep(120)
  check(snap().g1.tick === 777 && store.source.g1Ignored === 1, 'later G1 frames are counted, not kept')
  check(snap().channels.map((c) => c.topic).join() === '/a,/b,G1 frame' && store.handed === 0, 'the G1 frame is listed, and not decoded while nobody shows it')
  check(snap().notes.length === 0 && snap().state === 'ready', 'v1 text and the G1 frame cause no note and no state change')

  store.show('/a', 25)
  check(await until(() => client().subs.size === 1), 'showing a topic subscribes')
  const sub = [...client().subs][0]
  check(sub[0] === 1 && sub[1].channel === 1 && sub[1].maxHz === 25, 'subscription 1, on channel 1, at 25 Hz (id 0 is left for the G1 frame)')
  check(fake.publish('/a', X(7), NS(100)) === 1, 'the fake sends one message to the subscriber')
  check(await until(() => JSON.stringify(snap().latest.get('/a')?.value ?? '').includes('"x":7')), 'a message arrives as the newest value of its topic')
  check(snap().latest.get('/a').receiveNs === NS(100), 'with the bridge\'s receive time')
  check(store.plot('/a', 'x') === true, 'plot a field of a shown topic')
  check(await until(() => snap().plotted.length === 1), 'the snapshot hears of a plotted field')
  check(snap().plotted[0].key === '/a|x' && snap().plotted[0].topic === '/a' && snap().plotted[0].path === 'x', 'the snapshot lists the plotted field')
  for (let i = 0; i < 20; i++) fake.publish('/a', X(i), NS(200 + i * 0.01))
  check(await until(() => store.rings.get('/a|x').length === 20), 'twenty messages make twenty points')
  const w = store.rings.get('/a|x').window(-Infinity, Infinity)
  check(w.v.join() === Array.from({ length: 20 }, (_, i) => i).join() && Math.abs(w.t[19] - 200.19) < 1e-6, 'in order, with the right times')

  fake.stats(client(), [{ id: 1, rateHz: 30 }], [{ id: 1, forwarded: 100, droppedByRate: 5, oversize: 0 }])
  check(await until(() => snap().shown[0]?.forwarded === 100), 'stats reach the shown topic')
  check(snap().shown[0].rateHz === 30 && snap().shown[0].droppedByRate === 5 && snap().shown[0].gone === false, 'its rate and its rate-limit drops are shown')

  // the topic goes away and comes back
  const subscribesBefore = frameTypes(client()).filter((t) => t === 'subscribe').length
  fake.unadvertise([1])
  check(await until(() => snap().shown[0]?.gone === true && snap().channels.map((c) => c.topic).join() === '/b,G1 frame'), 'unadvertise: the topic leaves the list and is marked gone')
  check(!frameTypes(client()).includes('unsubscribe') && client().subs.size === 1, 'the subscription is kept, not cancelled')
  fake.advertise([chan(1, '/a')])
  check(await until(() => snap().shown[0]?.gone === false && snap().channels.map((c) => c.topic).join() === '/a,/b,G1 frame'), 'advertised again: back in the list')
  check(frameTypes(client()).filter((t) => t === 'subscribe').length === subscribesBefore, 'and no second subscribe was sent')
  fake.publish('/a', X(42), NS(300))
  check(await until(() => JSON.stringify(snap().latest.get('/a')?.value ?? '').includes('"x":42')), 'messages resume')

  // an unknown name waits, then subscribes by itself
  store.show('/later')
  await until(() => snap().shown.some((s) => s.topic === '/later'))
  await sleep(60) // nothing more comes: no subscribe
  check(client().subs.size === 1 && snap().shown.find((s) => s.topic === '/later')?.gone === true, 'a topic the bridge does not list yet is shown as waiting, with no subscribe')
  fake.advertise([chan(3, '/later')])
  check(await until(() => client().subs.size === 2), 'it is subscribed when it appears')

  // hiding
  store.hide('/a')
  check(await until(() => client().subs.size === 1), 'hiding cancels the subscription')
  check(frameTypes(client()).includes('unsubscribe') && client().frames.find((f) => f.type === 'unsubscribe').json.ids.join() === '1', 'with an unsubscribe of its id')
  check(await until(() => !snap().shown.some((s) => s.topic === '/a') && !snap().latest.has('/a')) && store.rings.keys().length === 0, 'the topic, its newest value and its plot are gone')
  check(worker.seen.includes('live-plot'), 'the worker was told about the plot')
  store.show('/a', 10)
  check(await until(() => client().subs.size === 2) && [...client().subs.keys()].join() === '2,3', 'showing it again takes the next id, not a reused one')

  // the connection drops
  fake.sockets[fake.sockets.length - 1].drop()
  check(await until(() => snap().state === 'reconnecting'), 'a dropped connection: reconnecting')
  check(snap().g1 === null && snap().channels.length === 0, 'the G1 tick and the topic list are cleared while it is down')
  check(await until(() => snap().state === 'ready' && fake.clients.length === 2 && snap().channels.length >= 2), 'it reconnects by itself')
  check(await until(() => client().subs.size === 2), 're-subscribes what was shown, from id 1 again')
  check([...client().subs.keys()].join() === '1,2', 'the subscription ids start again from 1')
  check(frameTypes(fake.clients[1])[0] === 'hello', 'the new connection starts with hello')
  fake.publish('/a', X(5), NS(400))
  check(await until(() => JSON.stringify(snap().latest.get('/a')?.value ?? '').includes('"x":5')), 'messages arrive on the new connection')

  store.close()
  check(snap().state === 'idle' || (await until(() => snap().state === 'idle')), 'close: idle')
  check(worker.terminated === true && fake.clients[1].closed === true, 'close stops the worker and the socket')
  store.dispose()
}
// 6c. errors from the bridge become notes
{
  const { fake, store, snap, client } = rig({ maxSubscriptions: 1 })
  store.open()
  await until(() => snap().state === 'ready')
  store.show('/a')
  store.show('/b')
  check(await until(() => snap().notes.some((n) => /Too many topics/.test(n))), 'too_many_subscriptions becomes a plain note')
  check(client().subs.size === 1, 'the bridge kept one subscription')
  fake.error(client(), 'unknown_channel')
  fake.error(client(), 'unknown_channel')
  check(await until(() => snap().notes.some((n) => /no longer has that topic/.test(n))) && snap().notes.filter((n) => /no longer has/.test(n)).length === 1, 'an error note is shown once when it repeats')
  for (let i = 0; i < 20; i++) fake.error(client(), 'x', 'message ' + i)
  await until(() => snap().notes.length >= 8)
  await sleep(120)
  check(snap().notes.length <= 8, 'at most 8 notes are kept')
  store.dispose()
}
// 6d. hostile bytes from a bridge
{
  const { fake, store, snap, client } = rig()
  store.open()
  await until(() => snap().state === 'ready')
  store.show('/a')
  await until(() => client().subs.size === 1)
  const lying = Buffer.alloc(16)
  lying.write('RCB2', 0, 'ascii')
  lying.writeUInt32LE(0xffffffff, 4)
  fake.binary(client(), lying)
  fake.binary(client(), Buffer.alloc(50))
  fake.transportText = fake.text(client(), { type: 'advertise', channels: 'nope' })
  fake.binary(client(), encodeBatch([{ sub: 1, ns: NS(1), payload: X(11) }]))
  check(await until(() => JSON.stringify(snap().latest.get('/a')?.value ?? '').includes('"x":11')), 'a damaged batch does not stop the next good one')
  check(snap().notes.length >= 1 && snap().notes.length <= 3, 'a damaged batch gives a note, once, not one per frame')
  const before = snap().notes.length
  fake.binary(client(), lying)
  fake.binary(client(), lying)
  await sleep(120)
  check(snap().notes.length === before, 'the same fault does not repeat its note')
  fake.sendBatch(client(), [{ sub: 1, ns: NS(2), payload: new Uint8Array(16 * 1024 * 1024 + 1) }, { sub: 1, ns: NS(3), payload: X(12) }])
  check(await until(() => JSON.stringify(snap().latest.get('/a')?.value ?? '').includes('"x":12')), 'a record over 16 MB is dropped and the next one is kept')
  check(store.source.oversizeDropped === 1 && snap().notes.some((n) => /over 16 MB/.test(n)), 'the oversize record is counted and noted')
  fake.sendBatch(client(), [{ sub: 99, ns: NS(4), payload: X(1) }, { sub: 0, ns: NS(5), payload: new Uint8Array(10) }])
  await until(() => snap().notes.some((n) => /G1 frame of a size/.test(n)))
  check(snap().state === 'ready' && snap().notes.some((n) => /G1 frame of a size/.test(n)), 'a record for an unknown subscription is ignored; a G1 record of the wrong size is noted')
  store.dispose()
}
// 6d2. messages in parts, end to end
{
  const WIDE = 'float64 x\nuint8[] data\n'
  const wide = (x, n = 200000) => T.encode(WIDE, { x, data: noise(n, x) })
  const { fake, store, snap, client } = rig({ channels: [chan(1, '/big', { schema: WIDE }), chan(2, '/b')] })
  const shows = (x) => until(() => snap().latest.get('/big')?.value?.x === x)
  // what is handed on, copied, because the worker takes the buffer away
  const seen = []
  const records = store.source.o.events.records
  store.source.o.events.records = (list) => {
    seen.push(...list.map((r) => ({ ...r, payload: r.payload.slice() })))
    records(list)
  }
  store.open()
  await until(() => snap().state === 'ready')
  store.show('/big')
  store.show('/b')
  await until(() => client().subs.size === 2)
  const sub = () => [...client().subs].find(([, s]) => s.channel !== 2)[0]
  fake.publish('/big', wide(1), NS(1))
  check((await shows(1)) && snap().latest.get('/big').value.data.count === 200000 && seen.length === 1 && same(seen[0].payload, wide(1)), 'a 200 kB message in parts is shown whole')
  const [p0, p1, p2, p3] = encodeParts({ sub: sub(), ns: NS(2), payload: wide(2) })
  for (const p of [p0, p1]) fake.binary(client(), p)
  fake.publish('/b', X(5), NS(2))
  check(await until(() => snap().latest.get('/b')?.value?.x === 5), 'a small message between two parts is shown at once')
  for (const p of [p2, p3]) fake.binary(client(), p)
  check(await shows(2), 'and the large one is whole after its last part')
  check(snap().notes.length === 0, 'without a note')

  // parts of a subscription the page does not have (it unsubscribed a moment ago): no note, and the current message goes on
  for (const p of [p0, p1]) fake.binary(client(), p)
  for (const p of encodeParts({ sub: 99, ns: NS(3), payload: wide(9) })) fake.binary(client(), p)
  for (const p of [p2, p3]) fake.binary(client(), p)
  await sleep(120)
  check(snap().notes.length === 0 && snap().latest.get('/big').value.x === 2, 'parts for an unknown subscription are dropped without a note')

  for (const p of [p0, p2, p0, p3]) fake.binary(client(), p)
  fake.publish('/big', wide(3), NS(4))
  check(await shows(3), 'a gap does not stop the next message')
  check(snap().notes.length === 1 && /large message is missing/.test(snap().notes[0]), 'two gaps give one note')
  fake.send(client(), { sub: sub(), ns: NS(5), payload: new Uint8Array(16 * 1024 * 1024 + 1) })
  fake.publish('/big', wide(4), NS(6))
  check((await shows(4)) && store.source.oversizeDropped === 1 && snap().notes.length === 2, 'a message over 16 MB in parts is counted and noted once, and the next one is shown')

  // half a message, then the topic is hidden and shown again
  const old = encodeParts({ sub: sub(), ns: NS(7), payload: wide(7) })
  for (const p of old.slice(0, 2)) fake.binary(client(), p)
  check(await until(() => store.source.joiner.now !== null), 'half a message is held')
  store.hide('/big')
  check(store.source.joiner.now === null, 'and given up as soon as its topic is hidden')
  store.show('/big')
  await until(() => client().subs.size === 2 && sub() !== old[0].readUInt32LE(4))
  for (const p of old.slice(2)) fake.binary(client(), p)
  fake.publish('/big', wide(8), NS(8))
  check((await shows(8)) && snap().notes.length === 2, 'the rest of a message from before it was hidden changes nothing')

  // half a message, then a new type
  const half = encodeParts({ sub: sub(), ns: NS(9), payload: wide(9) })
  seen.length = 0
  for (const p of half.slice(0, 2)) fake.binary(client(), p)
  fake.advertise([chan(5, '/big')])
  for (const p of half.slice(2)) fake.binary(client(), p)
  await sleep(120)
  check(!seen.some((r) => r.payload.length > 65536), 'a message that began with the old type is not read with the new one')

  // half a message, then the connection ends; ids start again, so the rest would fit the new subscription
  fake.unadvertise([5])
  fake.advertise([chan(1, '/big', { schema: WIDE })])
  await until(() => snap().channels.some((c) => c.id === 1))
  const reconnect = async () => {
    const before = client()
    fake.sockets.at(-1).drop()
    await until(() => client() !== before && client().subs.size === 2)
  }
  await reconnect()
  const lost = encodeParts({ sub: sub(), ns: NS(10), payload: wide(10) })
  for (const p of lost.slice(0, 2)) fake.binary(client(), p)
  await sleep(30)
  await reconnect()
  check(sub() === lost[0].readUInt32LE(4), 'after a reconnect the topic has the same subscription id as before')
  seen.length = 0
  for (const p of lost.slice(2)) fake.binary(client(), p)
  await sleep(120)
  check(seen.length === 0, 'the rest of a message from the lost connection is not joined to anything')
  fake.publish('/big', wide(11), NS(11))
  check(await until(() => seen.some((r) => r.payload.length > 65536)), 'and large messages come again after the reconnect')
  store.dispose()
}

// 6e. a slow worker: the page's queue stays bounded, and the loss is shown
{
  const { fake, store, snap, client } = rig({}, { workerDelay: 250 })
  store.open()
  await until(() => snap().state === 'ready')
  store.show('/a', 1000)
  await until(() => client().subs.size === 1)
  let peak = 0
  for (let i = 0; i < 30; i++) {
    fake.sendBatch(client(), Array.from({ length: 40 }, (_, k) => ({ sub: 1, ns: NS(1 + (i * 40 + k) * 0.001), payload: X(i * 40 + k) })))
    await sleep(2)
    peak = Math.max(peak, store.pending.size)
  }
  await sleep(60)
  peak = Math.max(peak, store.pending.size)
  check(peak <= 512 && store.pending.bytes <= 32 * 1024 * 1024, 'the queue never passed 512 messages')
  check((store.pending.droppedByPage.get(1) ?? 0) > 0, 'the loss is counted')
  check(await until(() => (snap().shown[0]?.droppedByPage ?? 0) > 0), 'and shown on the topic')
  check(await until(() => JSON.stringify(snap().latest.get('/a')?.value ?? '').includes('"x":1199'), 4000), 'the newest message still gets through')
  store.dispose()
}
// 6e2. the decoding worker stops (an error event): the page says so, is not left waiting, and a new open makes a new worker
{
  const fake = new FakeV2Bridge({ protocols: [1, 2], channels: [chan(1, '/a')] })
  fakes.push(fake)
  const workers = []
  const store = new T.TopicStore({
    bridge: { url: 'ws://bridge.test:8765/', createSocket: memorySocket(fake), backoffMs: [10], helloTimeoutMs: 400 },
    makeWorker: () => {
      const w = fakeWorker(workers.length === 0 ? 5000 : 0)
      workers.push(w)
      return w
    },
  })
  const snap = () => store.getSnapshot()
  store.open()
  check(await until(() => snap().state === 'ready'), 'worker error: the bridge is ready')
  store.show('/a')
  await until(() => fake.clients[0].subs.size === 1)
  fake.publish('/a', X(1), NS(1))
  check(await until(() => store.handed >= 1), 'worker error: a batch is in the worker, which will not answer')
  check(store.inFlight === true && typeof workers[0].onerror === 'function', 'worker error: the store waits for the ack and listens for the worker\'s error event')
  check(snap().decoderStopped === null, 'worker error: nothing is said while the decoder runs')
  workers[0].onerror?.({ message: 'Uncaught Error: check' })
  check(await until(() => snap().decoderStopped === 'The topic decoder stopped; reload the page to restart it.'), 'worker error: the page says the decoder stopped')
  check(workers[0].terminated === true && store.inFlight === false, 'worker error: the stopped worker is ended and the page no longer waits for it')
  store.open()
  check(workers.length === 2, 'worker error: a later open makes a new worker')
  fake.publish('/a', X(2), NS(2))
  check(await until(() => JSON.stringify(snap().latest.get('/a')?.value ?? '').includes('"x":2')), 'worker error: decoding resumes with the new worker')
  check(snap().decoderStopped === null, 'worker error: and the page no longer says that it stopped')
  store.dispose()
}
// the decoder's file is missing: the page's server is asked why, and an answer that comes too late changes nothing
{
  const fake = new FakeV2Bridge({ channels: [chan(1, '/a')] })
  const workers = []
  const store = new T.TopicStore({
    bridge: { url: 'ws://bridge.test:8765/', createSocket: memorySocket(fake), backoffMs: [10], helloTimeoutMs: 400 },
    makeWorker: () => {
      const w = fakeWorker(0)
      workers.push(w)
      return w
    },
  })
  const snap = () => store.getSnapshot()
  const had = Object.fromEntries(['document', 'location', 'fetch'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  const fake1 = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true })
  const waiting = []
  fake1('document', { querySelector: () => ({ getAttribute: () => '/assets/index-Old.js' }) })
  fake1('location', { origin: 'http://localhost:8780', pathname: '/' })
  fake1('fetch', () => new Promise((yes, no) => waiting.push({ yes, no })))
  const served = (entry) => new Response(`<div id="root"></div><script type="module" src="/assets/${entry}"></script>`)
  try {
    for (const [what, why, answer] of [
      ['the server is down', 'unreachable', (q) => q.no(new Error('refused'))],
      ['the server has a newer ROCO', 'updated', (q) => q.yes(served('index-New.js'))],
      ['the server has the same ROCO', 'same', (q) => q.yes(served('index-Old.js'))],
    ]) {
      store.open()
      workers.at(-1).onerror?.({})
      check(waiting.length === 1, `no decoder file, ${what}: the server is asked once`)
      answer(waiting.pop())
      check(await until(() => snap().decoderStopped === T.partText(why)), `no decoder file, ${what}: the page says so (${snap().decoderStopped})`)
      store.close()
      check(await until(() => snap().decoderStopped === null), `no decoder file, ${what}: closing the store ends the message`)
    }
    for (const again of [false, true]) {
      store.open()
      workers.at(-1).onerror?.({})
      store.close()
      if (again) store.open()
      waiting.pop()?.no(new Error('refused'))
      await sleep(150)
      check(snap().decoderStopped === null, `no decoder file: an answer after the store was closed${again ? ' and opened again' : ''} says nothing`)
    }
  } finally {
    store.dispose()
    for (const [k, d] of Object.entries(had)) {
      if (d) Object.defineProperty(globalThis, k, d)
      else delete globalThis[k]
    }
  }
}
// 6e2. the G1 frame as a topic: its channel, its values, and that the bridge is never asked for it
{
  const NAMES = T.G1_29DOF_PROFILE.joints.map((j) => j.id)
  const NOT_IN_23 = ['waist_roll_joint', 'waist_pitch_joint', ...['left', 'right'].flatMap((s) => [`${s}_wrist_pitch_joint`, `${s}_wrist_yaw_joint`])]
  const SLOTS = [...NAMES.entries()] // on the 29-DOF G1, joint i is motor i
  const { fake, store, snap, client } = rig()
  store.open()
  await until(() => snap().state === 'ready')
  const send = (tick, o, ns) => fake.binary(client(), encodeBatch([{ sub: 0, ns, payload: g1Frame(tick, o) }]))
  const newest = () => snap().latest.get('G1 frame')
  const listed = () => snap().channels.find((c) => c.id === 0)
  const fields = () => T.channelFields(listed())
  const asked = () => fake.allFrames().filter((f) => f.type !== 'hello').length

  check(!listed(), 'G1 topic: not listed before a frame came')
  send(1, {}, NS(1))
  check(await until(() => listed()), 'G1 topic: listed with the first frame')
  store.show('G1 frame')
  check(await until(() => newest()?.value.tick === 1), 'G1 topic: a frame that came before it was shown is there, as in a paused replay')
  check(newest().receiveNs === NS(1), "G1 topic: with the bridge's receive time")
  store.hide('G1 frame')
  await until(() => !newest())
  store.show('G1 frame')
  check(await until(() => newest()?.value.tick === 1), 'G1 topic: hidden and shown again, the same frame is there again')

  /** Every joint of `slots` ([motor, name]) and nothing else has the values the fake wrote for its motor. */
  const right = (v, slots, k) => JSON.stringify(v.joints) === JSON.stringify(Object.fromEntries(slots.map(([i, n]) => [n, g1Motor(i, k)])))
  store.plot('G1 frame', 'joints.left_knee_joint.q')
  store.plot('G1 frame', 'base.yaw')
  const ring = (path) => [...store.rings.peek(`G1 frame|${path}`).window(-Infinity, Infinity).v]
  for (let i = 0; i < 5; i++) send(10 + i, { k: i, base: [1.5, -2.5, 0.75] }, NS(2 + i / 10))
  check(await until(() => newest()?.value.tick === 14), 'G1 topic: later frames arrive while it is shown')
  const v = newest().value
  check(right(v, SLOTS, 4) && SLOTS.length === 29, `G1 topic: 29 joints with their own values (${JSON.stringify(v.joints.left_knee_joint)})`)
  check(v.mode_machine === 5 && JSON.stringify(v.imu) === JSON.stringify({ quaternion: [1, 0.25, 0.5, 0.75], gyroscope: [1.25, 1.5, 1.75], accelerometer: [2.25, 2.5, 9.75], temperature: 41 }), `G1 topic: robot type and IMU (${JSON.stringify(v.imu)})`)
  check(JSON.stringify(v.base) === JSON.stringify({ x: 1.5, y: -2.5, z: 0.75, roll: 0.125, pitch: -0.25, yaw: 3 }), `G1 topic: base (${JSON.stringify(v.base)})`)
  check(await until(() => ring('base.yaw').length === 5), 'G1 topic: every frame is a plotted point')
  check(ring('joints.left_knee_joint.q').join() === [0, 1, 2, 3, 4].map((k) => g1Motor(3, k).q).join(), `G1 topic: the plotted angles (${ring('joints.left_knee_joint.q').join()})`)

  // the list of fields and the decoded frame are written apart: each field leads to a number, and each number is a field
  const agree = (value) => {
    const paths = fields().map((f) => f.path)
    return paths.every((p) => T.readNumber(value, T.parsePath(p)) !== null) && T.numericFields(value).map((l) => l.path).sort().join() === [...paths].sort().join()
  }
  check(fields().length === 19 + 4 * 29 && agree(v), `G1 topic: the fields listed are the numbers of the frame (${fields().length})`)
  check(fields().every((f) => !f.dynamic && f.topic === 'G1 frame'), 'G1 topic: every field can be plotted')
  check(T.searchFields(T.buildFieldIndex(snap().channels), 'left knee tau')[0]?.path === 'joints.left_knee_joint.tau_est', 'G1 topic: the search finds a joint by words')
  send(15, {}, NS(3))
  check(await until(() => newest()?.value.tick === 15) && newest().value.base.x === null && newest().value.base.yaw === 3, 'G1 topic: a robot that gives no position has none, not an invented one')

  // damaged, and of the wrong length
  const bad = g1Frame(16)
  bad[100] ^= 1
  fake.binary(client(), encodeBatch([{ sub: 0, ns: NS(4), payload: bad }]))
  check(await until(() => snap().shown[0]?.decodeErrors === 1) && newest().value.tick === 15, 'G1 topic: a damaged frame is counted and not shown')
  fake.binary(client(), encodeBatch([{ sub: 0, ns: NS(4), payload: new Uint8Array(10) }]))
  check(await until(() => snap().notes.some((n) => /G1 frame of a size/.test(n))), 'G1 topic: a frame of another length is noted')
  check(throwsCode(() => T.decodeG1Frame(new Uint8Array(10)), 'truncated'), 'G1 topic: and the decoder refuses it too')
  const inside = Buffer.concat([Buffer.alloc(12), g1Frame(17), Buffer.alloc(4)])
  check(T.decodeG1Frame(new Uint8Array(inside.buffer, inside.byteOffset + 12, 2092)).tick === 17, 'G1 topic: a frame inside a larger buffer is read from its own place')

  // the rate: the bridge gives none for the G1 frame, so the page counts between two `stats`
  // (these `stats` only, not the bridge's own of every second; the first ones end the count of the frames above)
  clearInterval(fake.timer)
  fake.stats(client(), [], [])
  await sleep(60)
  const countFrom = performance.now()
  fake.stats(client(), [], [])
  await sleep(60)
  check(await until(() => snap().shown[0]?.rateHz === 0), `G1 topic: no frame between two stats is a rate of 0 (${snap().shown[0]?.rateHz})`)
  const countFromLatest = performance.now()
  for (let i = 0; i < 10; i++) send(20 + i, {}, NS(5 + i / 10))
  await sleep(140)
  const countTo = performance.now()
  fake.stats(client(), [], [])
  await until(() => (snap().shown[0]?.rateHz ?? 0) > 0)
  const g1Hz = snap().shown[0]?.rateHz
  const [least, most] = [10_000 / (performance.now() - countFrom), 10_000 / (countTo - countFromLatest)]
  check(g1Hz >= least && g1Hz <= most, `G1 topic: its rate is counted by the page (${g1Hz}, between ${least.toFixed(1)} and ${most.toFixed(1)})`)

  // another robot type: other joints, and the plots of the old ones go
  send(30, { mode: 4 }, NS(7))
  check(await until(() => newest()?.value.tick === 30), 'G1 topic: a 23-DOF frame is read')
  const slots23 = SLOTS.filter(([, n]) => !NOT_IN_23.includes(n))
  check(slots23.length === 23 && right(newest().value, slots23, 0), `G1 topic: 23 joints, without the wrists' pitch and yaw and the waist's roll and pitch (${Object.keys(newest().value.joints).length})`)
  check(fields().length === 19 + 4 * 23 && fields().every((f) => !NOT_IN_23.some((n) => f.path.includes(n))), `G1 topic: the field list has those 23 (${fields().length})`)
  check(snap().plotted.length === 0 && snap().notes.some((n) => /G1 frame changed type/.test(n)), 'G1 topic: the old plots go, with a note')
  const unknown = () => snap().notes.filter((n) => /does not know the robot type in the G1 frame \(mode_machine 77\)/.test(n)).length
  check(unknown() === 0, 'G1 topic: no note about a known type')
  send(31, { mode: 77 }, NS(8))
  send(32, { mode: 77 }, NS(8.1))
  check(await until(() => newest()?.value.tick === 32) && right(newest().value, Array.from({ length: 35 }, (_, i) => [i, `motor_${i}`]), 0), 'G1 topic: an unknown type gives motor_0 to motor_34')
  check(unknown() === 1 && fields().length === 19 + 4 * 35, 'G1 topic: with one note, and those fields')

  // a bridge cannot take its place
  fake.advertise([chan(0, '/zero'), chan(9, 'G1 frame')])
  fake.advertise([chan(10, '/last')])
  check(await until(() => snap().channels.some((c) => c.topic === '/last')) && !snap().channels.some((c) => c.topic === '/zero' || c.id === 9) && listed().encoding === T.G1_ENCODING, 'G1 topic: a bridge that lists id 0 or its name itself is not followed')

  fake.unadvertise([0, 10])
  check(await until(() => !snap().channels.some((c) => c.topic === '/last')) && !!listed() && !snap().shown[0].gone, 'G1 topic: a bridge that takes id 0 off its list does not take the G1 frame away')

  // a lost connection: gone from the list, still shown, back with the next frame
  fake.sockets.at(-1).drop()
  check(await until(() => !listed()) && (await until(() => snap().shown[0].gone)), 'G1 topic: gone with the connection')
  await until(() => snap().state === 'ready')
  send(40, {}, NS(9))
  check(await until(() => newest()?.value.tick === 40) && !snap().shown[0].gone, 'G1 topic: back after a reconnect, still shown')
  check(asked() === 0 && fake.badFrames().length === 0, `G1 topic: the bridge was never asked for it (${asked()} messages)`)
  store.dispose()
}
// 6e3. a topic that changes type loses its plots; a same-type re-advertise, and a reconnect, lose nothing
{
  const typeY = chan(1, '/a', { type: 'check/Y', schema: 'float64 y\n' })
  {
    const { fake, store, worker, snap, client } = rig()
    store.open()
    await until(() => snap().state === 'ready')
    store.show('/a')
    await until(() => client().subs.size === 1)
    store.plot('/a', 'x')
    fake.publish('/a', X(3), NS(5))
    check(await until(() => snap().latest.has('/a') && store.rings.peek('/a|x')?.length > 0), 'type change: a value and a plotted point are there')
    fake.advertise([chan(1, '/a')])
    await sleep(120)
    check(snap().latest.has('/a') && snap().plotted.length === 1 && store.rings.peek('/a|x')?.length > 0 && snap().notes.length === 0, 'type change: advertising the same type again changes nothing')
    fake.advertise([typeY])
    check(await until(() => snap().plotted.length === 0), 'type change: a new type removes the plotted fields')
    check(!snap().latest.has('/a') && store.rings.keys().length === 0, 'type change: and the old value and the points are gone')
    check(snap().notes.some((n) => /\/a changed type; its plots were removed\./.test(n)), 'type change: with one plain note')
    check(snap().shown.length === 1 && snap().shown[0].topic === '/a', 'type change: the topic stays shown')
    check(worker.plots.get(1)?.length === 0, 'type change: the worker is told it has no plot for it (its decoder drops plots only when the topic changes)')
    fake.publish('/a', T.encode('float64 y\n', { y: 9 }), NS(6))
    check(await until(() => JSON.stringify(snap().latest.get('/a')?.value ?? '').includes('"y":9')), 'type change: the new type decodes')
    store.dispose()
  }
  {
    const { fake, store, snap, client } = rig({}, { backoff: [200] })
    store.open()
    await until(() => snap().state === 'ready')
    store.show('/a')
    await until(() => client().subs.size === 1)
    store.plot('/a', 'x')
    fake.publish('/a', X(3), NS(5))
    await until(() => snap().latest.has('/a'))
    fake.sockets[fake.sockets.length - 1].drop()
    check(await until(() => snap().state === 'reconnecting'), 'reconnect: the connection is lost')
    check(await until(() => !snap().latest.has('/a')), 'reconnect: the old value is not kept as the newest message of a connection that ended')
    check(await until(() => snap().state === 'ready' && snap().channels.length === 2 && fake.clients.length === 2), 'reconnect: ready again')
    check(snap().plotted.length === 1 && snap().notes.every((n) => !/changed type/.test(n)), 'reconnect: the plotted field stays, and the empty list on the way caused no note')
    const before = store.rings.peek('/a|x')?.length ?? 0
    await until(() => client().subs.size === 1)
    fake.publish('/a', X(4), NS(8))
    check(await until(() => (store.rings.peek('/a|x')?.length ?? 0) > before), 'reconnect: the plot resumes with new points')
    // two senders of one topic whose messages changed places on the way, then a clock that is set back
    const plot = () => [...store.rings.peek('/a|x').window(-1, 100).v].join()
    for (const [x, s] of [[5, 8.2], [6, 8.1], [7, 3.3], [8, 8.3]]) {
      fake.publish('/a', X(x), NS(s))
      await until(() => JSON.stringify(snap().latest.get('/a')?.value ?? '').includes(`"x":${x}`))
    }
    check(plot().endsWith('4,5,8'), `plot: messages up to 5 s older than the newest are left out, and the history stays (${plot()})`)
    fake.publish('/a', X(9), NS(2))
    check(await until(() => plot() === '9'), `plot: a clock that is set back starts it again (${plot()})`)
    store.dispose()
  }
  {
    const { fake, store, snap, client } = rig({}, { backoff: [200] })
    store.open()
    await until(() => snap().state === 'ready')
    store.show('/a')
    await until(() => client().subs.size === 1)
    store.plot('/a', 'x')
    fake.sockets[fake.sockets.length - 1].drop()
    await until(() => snap().state === 'reconnecting')
    fake.channels.set(1, typeY)
    check(await until(() => snap().plotted.length === 0 && snap().notes.some((n) => /\/a changed type/.test(n))), 'reconnect: a type that changed while the bridge was away is caught')
    store.dispose()
  }
}
// 6f. no socket while the sample plays
{
  check(T.bridgeSocketAllowed({ search: '?demo=1', hosted: false }) === false, 'sample (?demo=1): no socket')
  check(T.bridgeSocketAllowed({ search: '', hosted: true }) === false, 'hosted without ?ws=: no socket')
  check(T.bridgeSocketAllowed({ search: '?ws=http://x', hosted: true }) === false, 'hosted with a ?ws= that is not ws: or wss:: no socket')
  check(T.bridgeSocketAllowed({ search: '?ws=ws://127.0.0.1:8765', hosted: true }) === true, 'hosted with a ws: address: allowed')
  check(T.bridgeSocketAllowed({ search: '', hosted: false }) === true, 'a local page with no parameters: allowed')
  check(T.bridgeSocketAllowed({ search: '?ws=ws://127.0.0.1:8765&demo=1', hosted: true }) === false, '?demo=1 wins over ?ws=')
  check(T.bridgeSocketAllowed({ search: '', hosted: false, sampleNow: true }) === false, 'the live sample state denies a socket on a local page')
  check(T.bridgeSocketAllowed({ search: '', hosted: true, sampleNow: false }) === false && T.bridgeSocketAllowed({ search: '?demo=1', hosted: false, sampleNow: false }) === false, 'the live state cannot allow what the address denies (hosted without ?ws=, ?demo=1)')
  check(T.bridgeSocketAllowed({ search: '?ws=ws://127.0.0.1:8765', hosted: true, sampleNow: false }) === true && T.bridgeSocketAllowed({ search: '', hosted: false, sampleNow: false }) === true, 'sampleNow false with an allowing address: allowed')
  let on = false
  const { fake, store, snap } = rig({}, { allowed: () => on })
  store.open()
  await sleep(80)
  check(snap().state === 'idle' && fake.clients.length === 0 && !fake.sockets, 'allowed() false: no socket was made')
  on = true
  store.close()
  store.open()
  check(await until(() => snap().state === 'ready') && fake.clients.length === 1, 'allowed() true: it connects')
  store.dispose()
  const bad = rig()
  bad.store = new T.TopicStore({ bridge: { url: 'http://x', createSocket: memorySocket(bad.fake) }, makeWorker: () => fakeWorker() })
  bad.store.open()
  check(await until(() => bad.store.getSnapshot().state === 'unsupported') && !bad.fake.sockets, 'an address that is not ws: or wss: opens nothing')
  bad.store.dispose()
}
// 6g. a bridge that never speaks
{
  const store = new T.TopicStore({ bridge: { url: 'ws://x/', createSocket: () => ({ binaryType: '', onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() { this.closed = true } }), helloTimeoutMs: 40, backoffMs: [20, 20] }, makeWorker: () => fakeWorker() })
  store.open()
  check(await until(() => store.getSnapshot().state === 'reconnecting'), 'a bridge that sends no hello is given up on, then tried again')
  store.dispose()
}

// 6h. a bridge that lists protocol 2 and then never answers the hello with a welcome
{
  const { fake, store, snap } = rig({ welcome: false }, { backoff: [300] })
  store.open()
  check(await until(() => snap().state === 'reconnecting', 2000), 'no welcome: the page gives up on the connection and waits to try again')
  check(fake.clients[0].closed === true, 'no welcome: the page closed that socket, so it holds no client slot')
  check(snap().channels.length === 0, 'no welcome: no topics are shown')
  store.dispose()
}
// 6i. a bridge that refuses the hello
{
  const { fake, store, snap } = rig({ refuse: true })
  store.open()
  check(await until(() => snap().state === 'unsupported', 2000), 'error unsupported_protocol at the handshake: state unsupported')
  check(fake.clients[0].closed === true, 'and the socket is closed')
  await sleep(150)
  check(fake.clients.length === 1, 'and the page does not ask again')
  check(/does not speak/.test(snap().stateNote ?? ''), 'and says why')
  store.dispose()
}
// the same error after the handshake is only a note
{
  const { fake, store, snap, client } = rig()
  store.open()
  await until(() => snap().state === 'ready')
  fake.error(client(), 'unsupported_protocol')
  check(await until(() => snap().notes.some((n) => /does not speak/.test(n))) && snap().state === 'ready', 'unsupported_protocol after the welcome is a note, not an end')
  store.dispose()
}

// 6z. a store that reads another source, which can jump in time (a recording). The worker here answers only when told to, one answer at a time.
{
  const dec = new T.LiveDecoder()
  let epoch = 0
  const out = []
  const w = {
    onmessage: null,
    onerror: null,
    terminated: false,
    seen: [],
    postMessage(m) {
      w.seen.push(m)
      if (m.type === 'live-channels') dec.setChannels(m.channels)
      else if (m.type === 'live-inspect') dec.setInspect(m.ids)
      else if (m.type === 'live-plot') dec.setPlot(m.channelId, m.fields)
      else if (m.type === 'live-joints') dec.setJoints(m.channelId)
      else if (m.type === 'live-reset') {
        epoch = m.epoch
        dec.reset()
      } else if (m.type === 'live-flush') out.push({ type: 'live-result', epoch: m.epoch, result: dec.flush(), settled: true })
      else if (m.type === 'live-records') {
        dec.push(m.records)
        out.push({ type: 'live-ack', epoch: m.epoch }, { type: 'live-result', epoch, result: dec.flush(), settled: false })
      }
    },
    terminate() {
      w.terminated = true
    },
  }
  const answer = (n = out.length) => out.splice(0, n).forEach((data) => w.onmessage({ data }))
  let events
  let hooks
  let refreshes = 0
  let idles = 0
  let stops = 0
  const subs = new Map()
  const store = new T.TopicStore({
    makeWorker: () => w,
    makeSource: (e, h) => {
      events = e
      hooks = h
      h.onIdle(() => idles++)
      h.onDecoderStopped(() => stops++)
      return {
        open() {
          e.channels([jsChan(1, '/js'), chan(2, '/x'), chan(3, '/y')])
          e.state('ready')
        },
        close: () => e.state('idle'),
        want: (topic, maxHz) => subs.set(topic, maxHz),
        unwant: (topic) => subs.delete(topic),
        subscriptions: () => [...subs].map(([topic, maxHz]) => ({ id: { '/js': 1, '/x': 2, '/y': 3 }[topic], topic, channelId: { '/js': 1, '/x': 2, '/y': 3 }[topic], maxHz })),
        refresh: () => refreshes++,
      }
    },
  })
  const rec = (channelId, s, payload) => ({ subscription: channelId, channelId, receiveNs: NS(s), payload: payload.slice() })
  // everything here answers at once, so the snapshot is the newest one when the store has no other on its way
  const now = async () => {
    await until(() => store.timer === null)
    return store.getSnapshot()
  }
  const points = (key) => [...(store.rings.peek(key)?.window(-1e9, 1e9).t ?? [])].join()
  check(hooks.idle() === false, 'another source: before the decoder is there the store is not idle')
  store.open()
  check(hooks.idle() === true && (await now()).state === 'ready' && store.getSnapshot().channels.length === 3, 'another source: opened, its topics are listed and the store is idle')
  store.show('/x')
  store.show('/x')
  check(refreshes === 1 && subs.get('/x') === 50, `another source: showing a topic asks it to read again, once (${refreshes})`)
  store.plot('/x', 'x')
  store.plot('/x', 'x')
  check(refreshes === 2, `another source: so does plotting a field (${refreshes})`)
  store.mapJoints('/js')
  check(refreshes >= 3 && subs.has('/js'), 'another source: and choosing the topic that moves the model')
  const before = refreshes
  store.unplot('/x', 'nothing')
  store.mapJoints(null)
  check(refreshes === before, 'another source: taking something away reads nothing')
  store.mapJoints('/js')
  check(refreshes === before + 1, 'another source: choosing a topic for the model that is shown already reads again')

  events.records([rec(2, 10, X(1)), rec(1, 10, joints(['a'], [1]))])
  check(hooks.idle() === false, 'a batch in the worker: not idle')
  events.records([rec(2, 11, X(2))])
  answer(1)
  check(hooks.idle() === false && idles === 0, 'acknowledged, but another batch was waiting: still not idle')
  answer()
  check(hooks.idle() === true && idles === 1, `all acknowledged: idle, and the source is told (${idles})`)
  let s = await now()
  check(s.latest.get('/x')?.value.x === 2 && s.joints?.positions[0] === 1 && points('/x|x') === '10,11', 'another source: its messages reach the inspector, the model and the plot')

  // a jump back to 5 s, with a batch of the old time still in the worker
  const kept = s.joints
  events.records([rec(2, 12, X(3)), rec(1, 12, joints(['a', 'late'], [2, 9]))])
  hooks.reset()
  check(points('/x|x') === '' && store.rings.keys().join() === '/x|x' && store.getSnapshot().plotted.length === 1, 'reset: the points go and the field stays plotted')
  check(hooks.idle() === false, 'reset: the old batch still keeps the worker busy')
  answer()
  s = await now()
  check(hooks.idle() === true && idles === 2, 'reset: its acknowledgement frees the worker')
  check(points('/x|x') === '' && s.latest.get('/x')?.value.x === 2 && s.joints === kept, 'reset: its result reaches neither the plot, nor the inspector, nor the model')
  events.records([rec(2, 4, X(40)), rec(1, 4, joints(['a'], [40]))])
  answer()
  events.records([rec(2, 5, X(50)), rec(1, 5, joints(['a'], [50]))])
  answer()
  s = await now()
  check(points('/x|x') === '4,5', `a jump: the plot fills (${points('/x|x')})`)
  check(s.latest.get('/x')?.value.x === 2 && s.joints === kept, 'a jump: until it has settled the inspector and the model keep what they had')
  hooks.settle()
  s = await now()
  check(s.joints === kept, 'a jump: asking to settle shows nothing by itself')
  answer()
  s = await now()
  check(s.latest.get('/x')?.value.x === 50 && s.latest.get('/x')?.receiveNs === NS(5), 'settled: the newest message of the jump is shown')
  check(s.joints?.names.join() === 'a' && s.joints.positions[0] === 50 && s.joints.names === kept.names, `settled: and its joints, without a joint that was only sent later (${s.joints?.names})`)
  events.records([rec(2, 5.1, X(51))])
  answer()
  s = await now()
  check(s.latest.get('/x')?.value.x === 51 && points('/x|x') === '4,5,5.1', 'settled: playing on shows each new message again')

  // two jumps, the first never settled; a topic without messages in the second
  hooks.reset()
  events.records([rec(2, 7, X(70)), rec(1, 7, joints(['a'], [70]))])
  hooks.settle()
  hooks.reset()
  answer()
  events.records([rec(1, 8, joints(['a'], [80]))])
  answer()
  s = await now()
  check(s.latest.get('/x')?.value.x === 51 && s.joints.positions[0] === 50 && points('/x|x') === '', 'two jumps: the first one, although it answered, shows nothing')
  hooks.settle()
  answer()
  s = await now()
  check(!s.latest.has('/x') && s.latest.has('/js') && s.joints.positions[0] === 80, 'two jumps: a topic that sent nothing before the second has no message any more')
  hooks.reset()
  hooks.settle()
  answer()
  s = await now()
  check(s.latest.size === 0 && s.joints === null, 'a jump with no message at all clears the inspector and the model')

  // what is taken away during a jump does not come back when it settles
  hooks.reset()
  events.records([rec(2, 6, X(60)), rec(1, 6, joints(['a'], [60])), rec(3, 6, X(61))])
  answer()
  store.hide('/x')
  store.mapJoints('/y')
  hooks.settle()
  answer()
  s = await now()
  check(!s.latest.has('/x') && s.joints === null && s.latest.has('/js'), 'a jump: a topic hidden meanwhile, or no longer the model\'s, stays away')

  // errors belong to the time before the jump
  events.records([rec(1, 6.5, Uint8Array.of(0, 1, 0, 0, 255, 255, 255, 127))])
  answer()
  s = await now()
  check(s.shown.find((t) => t.topic === '/js').decodeErrors === 1, 'a broken message is counted')
  hooks.reset()
  s = await now()
  check(s.shown.find((t) => t.topic === '/js').decodeErrors === 0, 'reset: the count starts again')

  // the decoder dies in the middle of the jump
  events.records([rec(1, 3, joints(['a'], [30]))])
  check(stops === 0, 'the source is not told of a stop that did not happen')
  w.onerror({ message: 'Uncaught Error: check' })
  s = await now()
  check(hooks.idle() === false && stops === 1 && w.terminated, 'a dead decoder is not idle, and the source is told')
  check(s.latest.size === 0 && s.joints === null, 'a decoder that dies during a jump leaves no message of the time before it')
  store.dispose()
}
// 6y. a recording as the source: its clock, and what it hands on when. Time is the check's own, so nothing waits.
{
  const at = (positionNs, lastMs, speed = 1) => ({ positionNs, speed, lastMs })
  let c = T.advance(at(5n, null), 100, NS(9))
  check(c.positionNs === 5n && c.lastMs === 100, 'clock: the first step only starts it')
  c = T.advance(at(NS(1), 100), 120, NS(9))
  check(c.positionNs === NS(1.02) && c.lastMs === 120, 'clock: 20 ms at 1x are 20 ms')
  check(T.advance(at(NS(1), 100, 8), 120, NS(9)).positionNs === NS(1.16) && T.advance(at(NS(1), 100, 0.25), 120, NS(9)).positionNs === NS(1.005), 'clock: 8x and 0.25x')
  check(T.advance(at(NS(1), 0), 2000, NS(9)).positionNs === NS(1.25), 'clock: a gap of 2 s moves it 250 ms')
  check(T.advance(at(NS(1), 100), 50, NS(9)).positionNs === NS(1), 'clock: a wall clock that goes back moves nothing')
  c = T.advance(at(NS(1), 100), 200, NS(1.04))
  check(c.positionNs === NS(1.04) && c.lastMs === 140, `clock: it stops at the limit and keeps the time that was left (${c.lastMs})`)
  check(T.advance(c, 200, NS(9)).positionNs === NS(1.1), 'clock: with the limit gone it catches up')
  c = T.advance(at(NS(2), 100), 200, NS(1))
  check(c.positionNs === NS(2) && c.lastMs === 100, 'clock: a limit behind it does not move it back')
}
const START = 1_700_000_000n * 1_000_000_000n
/** A recording of `msgs` ({s, ch, size}) with a file worker, a store and timers that are only as fast as the check says. */
function player({ msgs, channels = [chan(1, '/x'), chan(2, '/y')], windowS = 1, busyMs = 0, readMs = 1, scannedTo = null, want = ['/x'], fail = null, first = {} }) {
  let ms = 0
  let timers = []
  const p = { got: [], batches: [], resets: 0, settles: 0, sent: [], notes: [], lists: [], states: [], told: 0, early: 0, busyMs, readMs, fail, scannedTo, dead: false }
  const later = (fn, d) => {
    const t = { fn, at: ms + d }
    timers.push(t)
    return t
  }
  const all = msgs.map((m, n) => ({ ...m, ns: START + NS(m.s), n })).sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : a.n - b.n))
  const last = all[all.length - 1].ns
  const scanEnd = () => (p.scannedTo === null ? last : START + NS(p.scannedTo))
  let busy = false
  let idleFn
  let stoppedFn
  let cursor = null
  let turn = 0
  let source
  const events = {
    state: (s) => p.states.push(s),
    channels: (l) => p.lists.push(l),
    records: (records) => {
      if (busy) p.early++
      busy = true
      p.batches.push(records)
      for (const r of records) p.got.push({ s: Number(r.receiveNs - START) / 1e9, ch: r.channelId, sub: r.subscription, atMs: ms })
      later(() => {
        busy = false
        idleFn()
      }, p.busyMs)
    },
    stats() {},
    note: (t) => p.notes.push(t),
  }
  const hooks = {
    idle: () => !busy && !p.dead,
    onIdle: (fn) => (idleFn = fn),
    onDecoderStopped: (fn) => (stoppedFn = fn),
    reset: () => {
      p.resets++
      p.got = []
    },
    settle: () => {
      p.settles++
      p.settledAt = p.got.length
    },
  }
  const send = (r) => {
    p.sent.push(r)
    if (r.fromNs !== undefined) {
      turn++
      const toNs = r.toNs < scanEnd() ? r.toNs : scanEnd()
      const list = all.filter((m) => m.ns >= r.fromNs && m.ns <= toNs && r.channelIds.includes(m.ch))
      cursor = { list: r.back ? list.reverse() : list, back: r.back, end: r.back ? r.fromNs : toNs }
    }
    const mine = turn
    const cur = cursor
    later(() => {
      if (mine !== turn) return // like the worker: a newer read ends an older one without an answer
      if (p.fail) return source.onReply({ type: 'failed', code: 'corrupt', message: p.fail, id: r.id })
      const out = []
      let bytes = 0
      while (cur.list.length && out.length < r.maxMessages && bytes < r.maxBytes) {
        const m = cur.list.shift()
        const data = new Uint8Array(m.size ?? 8)
        bytes += data.length
        out.push({ channelId: m.ch, logNs: m.ns, data })
      }
      // the worker learns of the end only when it asks for one more
      const end = out.length < r.maxMessages && bytes < r.maxBytes
      const l = out[out.length - 1]?.logNs
      source.onReply({ type: 'batch', id: r.id, messages: out, end, reachedNs: end || l === undefined ? cur.end : cur.back ? l + 1n : l - 1n })
    }, p.readMs)
  }
  source = new T.RecordingSource({ events, hooks, send, windowS, now: () => ms, setTimer: (fn, d) => Object.assign(later(fn, d), { ticks: true }), clearTimer: (t) => (timers = timers.filter((x) => x !== t)) })
  source.subscribe(() => p.told++)
  p.source = source
  p.file = (over = {}) =>
    p.scannedTo === null
      ? source.onReply({ type: 'opened', channels, startNs: all[0].ns, endNs: last, messageCount: BigInt(all.length), indexed: true, ...over })
      : source.onReply({ type: 'scanning', channels, startNs: all[0].ns, scannedToNs: scanEnd(), fraction: 0.5, ...over })
  /** Lets `d` ms pass; `step` 0 runs what is due first. */
  p.run = async (d) => {
    const to = ms + d
    await Promise.resolve()
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      if (!timers.length || timers[0].at > to) break
      const t = timers.shift()
      ms = Math.max(ms, t.at)
      t.fn()
      await Promise.resolve()
    }
    ms = to
  }
  /** The page sleeps: time passes and no timer runs. */
  p.sleep = (d) => (ms += d)
  p.timers = () => timers.length
  /** Those of the source itself. */
  p.ticks = () => timers.filter((t) => t.ticks).length
  p.die = () => {
    p.dead = true
    stoppedFn()
  }
  p.t = () => source.getTransport()
  // where playback is; the page hears of it a little later
  p.pos = () => Number(source.build().positionNs - START) / 1e9
  p.lag = () => p.pos() - Number(p.t().positionNs - START) / 1e9
  p.seek = (s) => source.seek(START + NS(s))
  /** The seconds of the messages handed on since the last jump, and of those in the file from a to b, both included. */
  p.times = (ch) => p.got.filter((g) => ch === undefined || g.ch === ch).map((g) => g.s).join()
  p.inFile = (a, b, chs = [1]) => all.filter((m) => m.ns >= START + NS(a) && m.ns <= START + NS(b) && chs.includes(m.ch)).map((m) => Number(m.ns - START) / 1e9).join()
  for (const topic of want) source.want(topic, 50)
  p.file(first)
  source.open()
  return p
}
const steady = (hz, seconds, ch = 1, over = {}) => Array.from({ length: Math.round(hz * seconds) + 1 }, (_, i) => ({ s: i / hz, ch, ...over }))
{
  const p = player({ msgs: [...steady(20, 10), ...steady(5, 10, 2)] })
  await p.run(1000)
  let t = p.t()
  check(p.states.join() === 'ready' && p.lists[0].length === 2 && !t.playing && p.times() === '0' && p.timers() === 0, `recording: it opens paused, with what the file has at its start (${p.times()})`)
  check(t.positionNs === START && t.startNs === START && t.endNs === START + NS(10) && t.canPlay && !t.ended && t.scanning === null, 'recording: at its start, not ended')
  p.source.play()
  let exact = true
  for (let i = 0; i < 30; i++) {
    await p.run(37)
    if (p.times() !== p.inFile(0, p.pos()) || p.lag() > 0.07) exact = false
  }
  check(exact && p.pos() > 1.05 && p.pos() <= 1.11, `recording at 1x: what was handed on is what the file has up to the position (${p.pos()} s after 1.11 s)`)
  check(p.sent.every((r) => r.type === 'read' && r.channelIds.join() === '1'), 'recording: only shown topics are read')
  const ahead = p.sent.filter((r) => !r.back)
  check(ahead.length > 0 && ahead.every((r) => r.toNs - r.fromNs <= 2_000_000_000n) && ahead[ahead.length - 1].toNs <= START + NS(p.pos() + 2), 'recording: every read has an end, at most 2 s ahead')

  p.source.setSpeed(8)
  const from = p.pos()
  exact = true
  for (let i = 0; i < 20; i++) {
    await p.run(23)
    if (p.times() !== p.inFile(0, p.pos())) exact = false
  }
  check(exact && p.pos() - from > 3.3 && p.pos() - from <= 3.68, `recording at 8x: the same, eight times as fast (${(p.pos() - from).toFixed(2)} s in 0.46 s)`)
  check(!p.t().slow, 'recording: it keeps up, and says nothing else')
  p.source.setSpeed(3)
  check(p.t().speed === 8, 'recording: a speed that is not offered is ignored')

  p.source.pause()
  const held = p.times()
  const stood = p.pos()
  await p.run(1000)
  check(p.times() === held && p.pos() === stood && !p.t().playing && p.timers() === 0, 'recording: a pause hands on nothing, and no timer is left')

  p.source.setSpeed(1)
  p.seek(2)
  check(p.t().seeking && p.pos() === 2, 'recording: a jump says so, at the new position')
  await p.run(100)
  check(p.times() === p.inFile(1, 2) && p.settledAt === p.got.length && !p.t().seeking && !p.t().playing, `recording: a jump back gives the window that ends there, then settles (${p.times()})`)
  p.seek(8.02)
  await p.run(100)
  check(p.times() === p.inFile(7.02, 8.02), `recording: so does a jump forward (${p.times()})`)
  p.source.play()
  await p.run(500)
  check(p.times() === p.inFile(7.02, p.pos()) && p.pos() > 8.45, 'recording: playing on after a jump repeats nothing and leaves nothing out')
  p.seek(3)
  await p.run(300)
  check(p.t().playing && p.pos() > 3.2 && p.times() === p.inFile(2, p.pos()), 'recording: a jump while it plays goes on playing')
  p.seek(1)
  await p.run(200)
  p.source.setWindow(0.5)
  await p.run(5)
  const reads = p.sent.filter((r) => r.back).length
  p.source.setWindow(1)
  p.source.setWindow(2)
  await p.run(5)
  check(p.sent.filter((r) => r.back).length === reads + 1, 'recording: a longer window is read again, a shorter one is not, and several changes in one turn read once')

  const resets = p.resets
  p.seek(4)
  p.seek(6)
  check(p.pos() === 6 && p.resets === resets + 2, 'recording: two quick jumps both start clean')
  check(p.t().playing && p.lag() === 0, 'recording: the page hears of a jump at once, also while it plays')
  p.source.pause()
  await p.run(100)
  check(p.pos() === 6 && p.times() === p.inFile(4, 6), 'recording: and it ends at the second')
  p.seek(-5)
  check(p.pos() === 0, 'recording: a jump before the start goes to the start')
  p.seek(99)
  await p.run(100)
  check(p.pos() === 10 && p.t().ended && p.times() === p.inFile(8, 10), 'recording: one past the end goes to the end')
  p.source.play()
  await p.run(300)
  check(p.pos() > 0.2 && p.pos() < 0.31 && p.times() === p.inFile(0, p.pos()) && p.t().playing, 'recording: Play at the end starts again from the beginning')
  p.seek(9.5)
  await p.run(1000)
  check(p.t().positionNs === START + NS(10) && p.t().ended && !p.t().playing && p.timers() === 0 && p.times() === p.inFile(7.5, 10), 'recording: it ends exactly at the end, with the last message')

  p.source.play()
  await p.run(500)
  const before = p.pos()
  p.sleep(2000)
  await p.run(0)
  check(p.pos() - before > 0.2 && p.pos() - before <= 0.25, `recording: 2 s in a hidden tab move it 250 ms at most (${(p.pos() - before).toFixed(3)})`)
  p.told = 0
  await p.run(1000)
  check(p.told >= 10 && p.told <= 22, `recording: the page hears of the position at most 20 times a second (${p.told})`)

  // hiding a topic, and showing another
  p.source.unwant('/x')
  const n = p.got.length
  await p.run(400)
  check(p.got.length === n && p.t().playing, 'recording: messages of a topic that was hidden meanwhile are not handed on, and the clock goes on')
  p.source.want('/y', 50)
  p.source.refresh()
  p.source.refresh()
  await p.run(100)
  check(p.got.length > 0 && p.got.every((g) => g.ch === 2 && g.sub === 2) && p.times() === p.inFile(Math.max(0, p.got[0].s), p.pos(), [2]), 'recording: a topic shown now gets its window and plays on')
  p.source.close()
  const total = p.got.length
  check(p.ticks() === 0 && p.states.join() === 'ready,idle', 'recording: closed, with its timer')
  await p.run(1000)
  check(p.timers() === 0 && p.got.length === total, 'recording: closing leaves no timer and hands on nothing more')
}
{
  // the store sets the pace
  const p = player({ msgs: steady(100, 20), busyMs: 700, windowS: 5 })
  p.source.want('/x', 1000)
  await p.run(1000)
  p.source.play()
  await p.run(7000)
  check(p.pos() > 1 && p.pos() < 4 && p.t().slow, `recording: while the store is busy the clock waits, and it says it is slow (${p.pos().toFixed(2)} s in 7 s)`)
  check(p.times() === p.inFile(0, p.pos()), 'recording: and no message is dropped to keep pace')
  p.busyMs = 0
  await p.run(3000)
  check(!p.t().slow, 'recording: with the store free again it is not slow any more')
  p.source.pause()
  const pos = p.pos()
  await p.run(100)
  check(p.pos() === pos && p.times() === p.inFile(0, pos), 'recording: a pause stands where the last message was handed on')
  p.busyMs = 50
  const batches = p.batches.length
  p.source.play()
  p.seek(15)
  await p.run(1000)
  check(p.batches.length > batches + 1 && p.pos() > 15 && p.times() === p.inFile(10, p.pos()) && p.early === 0, `recording: the store gets nothing more while it is busy (${p.early} times too early)`)
}
{
  // thinning
  const jitter = steady(50, 10).map((m, i) => ({ ...m, s: m.s + (i % 2 ? 0.0015 : 0) }))
  const p = player({ msgs: [...jitter, ...steady(200, 10, 2)], want: ['/x', '/y'], windowS: 2 })
  p.seek(4.003)
  await p.run(100)
  check(p.times(1) === p.inFile(2.003, 4.003), 'thinning: a 50 Hz topic with some jitter keeps every message at 50 Hz')
  const y = p.got.filter((g) => g.ch === 2)
  check(y.length >= 95 && y.length <= 101 && y[y.length - 1].s === 4, `thinning: a 200 Hz topic is shown at 50 Hz, with the newest message before the position (${y.length} in 2 s, last ${y[y.length - 1]?.s})`)
  p.source.play()
  await p.run(1000)
  const on = p.got.filter((g) => g.ch === 2 && g.s > 4)
  check(on.length >= 45 && on.length <= 51 && on[0].s - 4 >= 0.018, `thinning: the same while it plays, counted on from the window (${on.length} in 1 s)`)
}
{
  // the bounds
  const P = T.PLAYBACK
  const old = { ...P }
  P.readMessages = 10
  P.windowBytes = 30 * 8
  const p = player({ msgs: steady(20, 10), windowS: 5 })
  p.seek(8)
  await p.run(100)
  check(p.times() === p.inFile(6.55, 8), `window: over the byte limit the oldest part is missing, never the newest (${p.times()})`)
  check(/^The plot starts at 6\.6 s: /.test(p.t().note ?? ''), `window: and a note says where it starts (${p.t().note})`)
  p.seek(0.5)
  await p.run(100)
  check(p.t().note === null, 'window: the note goes with the next jump')
  P.windowBytes = old.windowBytes
  p.readMs = 600
  p.seek(8)
  await p.run(3000)
  check(p.times() === p.inFile(6.55, 8) && /too long/.test(p.t().note ?? ''), `window: the same after 1.5 s of reading (${p.got.length}; ${p.t().note})`)
  p.readMs = 5000
  p.seek(6)
  await p.run(6000)
  check(p.times() === p.inFile(5.55, 6), 'window: the first answer is always used, however long it took')
  Object.assign(P, old)

  P.batchBytes = 100
  P.batchMessages = 7
  P.aheadBytes = 200
  P.readBytes = 80
  const q = player({ msgs: [...steady(20, 4), { s: 1.01, ch: 1, size: 5000 }, { s: 1.01, ch: 1, size: 5000 }], windowS: 5 })
  q.source.want('/x', 1000)
  q.seek(4)
  await q.run(200)
  const size = (b) => b.reduce((n, r) => n + r.payload.length, 0)
  check(q.batches.every((b) => b.length <= 7 && (b.length === 1 || size(b) <= 100)) && q.batches.some((b) => size(b) === 5000), 'batches: bounded in messages and bytes; one message over the limit goes alone')
  const seen = q.sent.length
  q.seek(0)
  q.source.play()
  await q.run(100)
  check(q.sent.length - seen <= 8, `ahead: it stops asking when enough bytes wait (${q.sent.length - seen} reads)`)
  await q.run(2500)
  check(q.pos() > 2.3 && q.got.filter((g) => g.s === 1.01).length >= 1, `ahead: two large messages of one time do not stop it (${q.pos()})`)
  Object.assign(P, old)
}
{
  // a topic with a lot of data: what waits is bounded by its bytes, not only by its time
  const P = T.PLAYBACK
  const old = { ...P }
  P.aheadBytes = 2000
  P.readBytes = 500
  const p = player({ msgs: steady(200, 10, 1, { size: 100 }) })
  p.source.want('/x', 1000)
  await p.run(10)
  const seen = p.sent.length
  p.source.play()
  await p.run(100)
  check(p.sent.length - seen >= 4 && p.sent.length - seen <= 10, `ahead: a large topic is not read 2 s ahead (${p.sent.length - seen} reads of 80)`)
  Object.assign(P, old)
}
{
  // the decoder dies
  const p = player({ msgs: steady(20, 10) })
  p.source.play()
  await p.run(500)
  p.die()
  const pos = p.pos()
  check(!p.t().playing && !p.t().canPlay && pos > 0.4 && p.timers() <= 2, 'decoder stopped: playback pauses where it was')
  p.source.play()
  await p.run(500)
  check(!p.t().playing && p.pos() === pos && p.timers() === 0, 'decoder stopped: Play does nothing')
  p.seek(5)
  await p.run(100)
  check(p.pos() === 5 && !p.t().seeking, 'decoder stopped: a jump does not wait for ever')
}
{
  // the file cannot be read any further
  const p = player({ msgs: steady(20, 10) })
  p.source.play()
  await p.run(100)
  p.fail = 'This recording could not be read.'
  await p.run(4000)
  check(!p.t().playing && p.t().note === p.fail && p.timers() === 0, `read error: playback stops with the reader's message (${p.t().note})`)
  const settles = p.settles
  p.seek(5)
  await p.run(100)
  check(!p.t().seeking && p.settles === settles + 1 && p.t().note === p.fail && p.got.length === 0, 'read error: a jump ends too, and what was held back is given free')
  p.source.onReply({ type: 'failed', code: 'corrupt', message: 'old', id: 1 })
  p.source.onReply({ type: 'batch', id: 1, messages: [{ channelId: 1, logNs: START, data: new Uint8Array(8) }], end: true, reachedNs: START })
  await p.run(10)
  check(p.t().note === p.fail && p.got.length === 0, 'an answer to an older read is not used')
  p.fail = null
  p.source.play()
  await p.run(500)
  check(p.pos() > 5.4 && p.times() === p.inFile(5.01, p.pos()) && p.t().note === null, 'read error: Play tries again')
}
{
  // part of the window was read before the damage; the answers are given by hand
  for (const busyMs of [0, 30]) {
    const p = player({ msgs: steady(20, 10), busyMs })
    await p.run(100)
    p.source.play()
    await p.run(100)
    p.readMs = 1e9
    p.seek(5)
    const ask = p.sent[p.sent.length - 1]
    const messages = [5, 4.95, 4.9].map((s) => ({ channelId: 1, logNs: START + NS(s), data: new Uint8Array(8) }))
    p.source.onReply({ type: 'batch', id: ask.id, messages, end: false, reachedNs: START + NS(4.9) + 1n })
    p.source.onReply({ type: 'failed', id: p.sent[p.sent.length - 1].id, code: 'corrupt', message: 'damaged' })
    await p.run(200)
    const t = p.t()
    check(p.times() === '4.9,4.95,5' && p.settledAt === 3 && !t.seeking && p.pos() === 5, `read error inside the window (decoder busy ${busyMs} ms): what was read after the damage is shown (${p.times()})`)
    check(!t.playing && t.note === 'damaged' && p.ticks() === 0, 'read error inside the window: playback stops with the message')
    p.readMs = 1
    p.source.play()
    await p.run(500)
    check(p.times() === `4.9,4.95,5,${p.inFile(5.01, p.pos())}` && p.pos() > 5.3 && p.t().note === null, 'read error inside the window: Play goes on after it')
    p.source.close()
  }
}
{
  // refused with two topics, and the note says that fewer may help
  const p = player({ msgs: [...steady(10, 4), ...steady(10, 4, 2)], want: ['/x', '/y'] })
  await p.run(100)
  p.source.unwant('/z')
  p.fail = 'Showing fewer topics may help.'
  p.seek(2)
  await p.run(100)
  const reads = p.sent.length
  p.fail = null
  p.source.unwant('/z')
  await p.run(100)
  check(p.sent.length === reads && p.t().note !== null, 'refused read: hiding a topic that is not shown reads nothing')
  p.source.unwant('/y')
  await p.run(100)
  check(p.sent.length === reads + 1 && p.times() === p.inFile(1, 2) && p.t().note === null, `refused read: hiding a topic tries again (${p.times()})`)
  p.source.unwant('/x')
  await p.run(100)
  check(p.sent.length === reads + 1, 'without an error, hiding a topic reads nothing')
}
{
  // one topic, several channels
  const other = 'float32 y\n'
  const channels = [chan(1, '/x', { rateHz: 1 }), chan(3, '/x', { rateHz: 2 }), chan(4, '/x', { type: 'check/Y', schema: other, rateHz: 2.5 }), chan(2, '/y')]
  const p = player({ msgs: [...steady(1, 10), ...steady(2, 10, 3).map((m) => ({ ...m, s: m.s + 0.1 })), ...steady(2.5, 10, 4)], channels, windowS: 5 })
  p.seek(5)
  await p.run(100)
  const list = p.lists[p.lists.length - 1]
  check(list.length === 2 && list.find((c) => c.topic === '/x').type === 'check/X' && list.find((c) => c.topic === '/x').rateHz === 3, 'one topic on three channels: listed once, as the type with the most messages')
  check(p.times() === p.inFile(0, 5, [1, 3]) && new Set(p.got.map((g) => g.ch)).size === 1, `the channels of that type are read as one, in time order (${p.times()})`)
  check(p.notes.length === 1 && p.notes[0].includes('/x') && p.notes[0].includes('check/X'), `and a note names the topic (${p.notes})`)
  check(p.source.subscriptions().length === 1 && p.source.subscriptions()[0].channelId === list.find((c) => c.topic === '/x').id, 'its subscription is on the listed channel')
}
{
  // a file without an index, played while it is being read
  const channels = [chan(1, '/x')]
  const p = player({ msgs: [...steady(20, 4), ...steady(20, 4, 2)], channels, scannedTo: 1, want: ['/x', '/y'] })
  await p.run(50)
  check(p.t().scanning === 0.5 && p.t().endNs === START + NS(1) && !p.t().ended && p.times() === '0', 'scanning: it opens at the start, with the end known so far')
  p.seek(0.5)
  await p.run(50)
  check(p.pos() === 0 && !p.t().seeking, 'scanning: jumping has to wait')
  p.source.play()
  await p.run(500)
  check(p.pos() > 0.4 && p.times() === p.inFile(0, p.pos()) && !p.t().waiting, 'scanning: it plays meanwhile')
  await p.run(1500)
  check(p.pos() === 1 && p.t().waiting && p.t().playing && !p.t().ended && !p.t().slow, 'scanning: at the end of what was read it waits, which is neither the end nor slowness')
  p.scannedTo = 2
  p.file()
  await p.run(500)
  check(p.pos() > 1.4 && !p.t().waiting && p.times() === p.inFile(0, p.pos()), 'scanning: it goes on when more was read')
  const resets = p.resets
  channels.push(chan(2, '/y'))
  p.file()
  await p.run(20)
  check(p.resets === resets + 1 && p.got.some((g) => g.ch === 2) && p.lists[p.lists.length - 1].length === 2, 'scanning: a shown topic that is only found now gets its window')
  p.file()
  await p.run(20)
  check(p.resets === resets + 1, 'scanning: news of the same topics reads nothing again')
  p.scannedTo = null
  p.file()
  await p.run(100)
  check(p.resets === resets + 2 && p.t().playing && p.t().scanning === null && p.t().endNs === START + NS(4), 'the reading ended: the window is read once more, and playback goes on')
  p.seek(3)
  await p.run(2000)
  check(p.pos() === 4 && p.t().ended, 'and jumping works')
}
{
  // the first messages of a file are not always its earliest
  const p = player({ msgs: steady(20, 4), scannedTo: 1, want: [] })
  p.file({ startNs: START - NS(1) })
  check(p.t().positionNs === START - NS(1), 'scanning: an earlier beginning moves a recording that was not played yet')
  p.source.play()
  await p.run(200)
  const pos = p.pos()
  check(pos > -0.9 && p.sent.length === 0 && p.timers() === 1, 'nothing shown: the clock runs and nothing is read')
  p.file({ startNs: START - NS(2) })
  check(p.pos() === pos, 'and not one that is playing')
  p.source.close()
}
{
  const p = player({ msgs: steady(10, 5).map((m) => ({ ...m, s: m.s - 1 })), scannedTo: 1, first: { startNs: START } })
  await p.run(100)
  p.got = []
  p.source.refresh()
  await p.run(100)
  const { resets } = p
  p.file({ startNs: START })
  await p.run(100)
  check(p.resets === resets && p.pos() === 0, 'scanning: the same beginning again reads nothing')
  p.file({ startNs: START - NS(1) })
  await p.run(100)
  check(p.resets === resets + 1 && p.pos() === -1 && p.times() === '-1', `scanning: an earlier beginning is shown at once, without what was there before (${p.times()})`)
  p.source.play()
  await p.run(1500)
  check(p.pos() > 0.3 && p.times() === p.inFile(-1, p.pos()), `scanning: playing from there hands every message on once (${p.times()})`)
  p.source.close()
}
{
  // together: a real file, the real store and the real decoder
  const bytes = await T.makeMcap({ count: 3000, stepNs: 2_000_000n, chunkSize: 5000 })
  const file = await T.openMcap(T.blobReadable(new Blob([bytes])))
  let source
  let messages = null
  const send = async (r) => {
    if (r.fromNs !== undefined) messages = file.messages(r.fromNs, { toNs: r.toNs, channelIds: r.channelIds, back: r.back })
    const mine = messages
    const out = []
    let end = false
    while (out.length < r.maxMessages) {
      const m = await mine.next()
      if (m.done) {
        end = true
        break
      }
      out.push({ channelId: m.value.channelId, logNs: m.value.logNs, data: m.value.data.slice() })
    }
    if (mine === messages) source.onReply({ type: 'batch', id: r.id, messages: out, end, reachedNs: end ? (r.back ? r.fromNs : r.toNs) : r.back ? out[out.length - 1].logNs + 1n : out[out.length - 1].logNs - 1n })
  }
  const store = new T.TopicStore({ makeWorker: () => fakeWorker(30), makeSource: (events, hooks) => (source = new T.RecordingSource({ events, hooks, send, windowS: 1 })) })
  source.onReply({ type: 'opened', channels: file.channels, startNs: file.startNs, endNs: file.endNs, messageCount: file.messageCount, indexed: true })
  store.open()
  store.show('/a', 1000)
  store.plot('/a', 'x')
  store.show('/b', 1000)
  const t0 = Number(file.startNs) / 1e9
  const xs = () => [...store.rings.peek('/a|x').window(0, 1e12).v]
  source.seek(file.startNs + NS(3))
  check(await until(() => !source.getTransport().seeking && store.getSnapshot().latest.get('/a')?.value.x === 1500), `together: a jump to 3 s shows the message of 3 s (${store.getSnapshot().latest.get('/a')?.value.x})`)
  const w = xs()
  check(w.length === 167 && w[0] === 1002 && w[166] === 1500 && w.every((x, i) => x === 1002 + 3 * i), `together: the plot holds the second before it, whole (${w.length}, ${w[0]} to ${w[w.length - 1]})`)
  source.setSpeed(8)
  source.play()
  check(await until(() => source.getTransport().ended, 5000), 'together: played at 8x to the end')
  check(await until(() => xs().length === 167 + 499), `together: every message reached the plot (${xs().length})`)
  check([...store.pending.droppedByPage.values()].every((n) => n === 0) && store.rings.peek('/a|x').newest - t0 > 5.99, 'together: none was dropped on the way')
  store.dispose()
}
{
  // the real file worker and a file with one damaged chunk: a jump to 3 s with 1 s before it
  const good = await T.makeMcap({ count: 3000, stepNs: 2_000_000n, chunkSize: 5000 })
  const dv = new DataView(good.buffer)
  const bad = good.slice()
  let damagedTo = 0
  for (let at = 8; good[at] !== 0x02; at += 9 + Number(dv.getBigUint64(at + 1, true))) {
    const from = Number(dv.getBigUint64(at + 9, true) - START) / 1e9
    const to = Number(dv.getBigUint64(at + 17, true) - START) / 1e9
    if (good[at] !== 0x06 || from > 2.5 || to < 2.5) continue
    bad[at + 9 + Number(dv.getBigUint64(at + 1, true)) - 1] ^= 0xff
    damagedTo = to
  }
  const code = await bundle('src/workers/topicWorker.ts')
  for (const [name, bytes] of Object.entries({ good, bad })) {
    let source
    const answers = []
    const got = []
    globalThis.self = {
      postMessage: (m) => {
        if (m.type === 'batch' || m.type === 'failed') answers.push(m)
        setTimeout(() => source.onReply(m))
      },
    }
    const worker = globalThis.self
    await import('data:text/javascript;base64,' + Buffer.from(`${code}\n// ${name}`).toString('base64'))
    delete globalThis.self
    const send = (data) => worker.onmessage({ data })
    source = new T.RecordingSource({
      windowS: 1,
      send,
      events: { state() {}, channels() {}, stats() {}, note() {}, records: (r) => got.push(...r.map((x) => Number(x.receiveNs - START) / 1e9)) },
      hooks: { idle: () => true, onIdle() {}, onDecoderStopped() {}, reset: () => (got.length = 0), settle() {} },
    })
    send({ type: 'open', file: new Blob([bytes]) })
    await until(() => source.getTransport().endNs > 0n)
    source.want('/a', 1000)
    source.open()
    await until(() => got.length === 1)
    answers.length = 0
    source.seek(START + NS(3))
    await until(() => !source.getTransport().seeking)
    const { note } = source.getTransport()
    if (name === 'good') {
      check(got.length === 167 && note === null, `damaged chunk, control: without damage the whole second is shown (${got.length})`)
      continue
    }
    check(damagedTo > 2.5 && damagedTo < 2.8 && got.length > 60 && got[0] > damagedTo && got[0] < damagedTo + 0.01 && got[got.length - 1] === 3, `damaged chunk: everything after it is shown (${got.length} messages, from ${got[0]} s; damaged up to ${damagedTo} s)`)
    check(/checksum/.test(note) && answers.map((a) => a.type).join() === 'batch,failed' && answers[0].end === false && answers[0].reachedNs === START + NS(got[0]) + 1n, `damaged chunk: the worker says how far the good part reaches, then why it ends (${answers.map((a) => a.type)}; ${note})`)
    send({ type: 'read', id: 900, maxMessages: 10, maxBytes: 1000 })
    await until(() => answers.length === 3)
    check(answers[2]?.type === 'failed' && answers[2].id === 900, `damaged chunk: asking for more fails again, and does not start the file over (${answers[2]?.type})`)
    send({ type: 'read', id: 901, fromNs: START, maxMessages: 10, maxBytes: 1000 })
    await until(() => answers.length === 4)
    check(answers[3]?.type === 'batch' && answers[3].messages.length === 10, 'damaged chunk: a new read elsewhere works')
  }
}
// the decoder forgets what it was told before a jump, and keeps what it compiled
{
  const d = new T.LiveDecoder()
  d.setChannels([jsChan(1, '/js'), chan(2, '/x')])
  d.setInspect([1, 2])
  d.setPlot(2, [{ key: '/x|x', path: 'x' }])
  d.setJoints(1)
  const at = (channelId, s, data) => ({ channelId, receiveNs: NS(s), data })
  d.push([at(1, 9, joints(['a', 'b'], [1, 2])), at(2, 9, X(1)), at(2, 9.1, Uint8Array.of(0))])
  d.reset()
  check(d.flush() === null, 'decoder reset: nothing is left to send')
  d.push([at(1, 1, joints(['a'], [3])), at(2, 1, X(4))])
  const r = d.flush()
  check(r.joints.names.join() === 'a' && r.latest.length === 2 && r.points[0].t.join() === '1' && r.errors.length === 0 && r.decoded === 2, 'decoder reset: only what came after it is sent, and what is shown stays shown')
}

// --- 6s. a ROS 2 bridge, a bridge that goes silent, and data that comes late -----------------------------------------------------
// 6s.1 the hello of a ROS 2 bridge. It may come from any program, so every field is checked
{
  const real = new FakeV2Bridge({ ros2: {} }).hello()
  const t = T.topicsOnlyOf(real)
  check(JSON.stringify(t) === '{"domain":7,"distro":"humble","rmw":"rmw_cyclonedds_cpp","path":"native"}', `ROS 2 hello: what it says is read (${JSON.stringify(t)})`)
  check(T.ros2Name(t) === 'Humble · domain 7', `ROS 2 hello: its name (${T.ros2Name(t)})`)
  for (const source of ['robot', 'sim', 'replay', 'ROS2', 'ros2 ', undefined, null, 2, ['ros2'], { ros2: 1 }]) check(T.topicsOnlyOf({ ...real, source }) === null, `ROS 2 hello: source ${JSON.stringify(source)} is no ROS 2 bridge`)
  check(T.topicsOnlyOf({ ...real, readOnly: false }) !== null, 'ROS 2 hello: readOnly false changes nothing, such a bridge never takes commands')
  const empty = '{"domain":null,"distro":null,"rmw":null,"path":null}'
  check(JSON.stringify(T.topicsOnlyOf({ source: 'ros2' })) === empty && T.ros2Name(T.topicsOnlyOf({ source: 'ros2' })) === '', 'ROS 2 hello: with no other field it is still one, without a name')
  const long = 'x'.repeat(1e6)
  for (const bad of [{ domain: '7', distro: 7, rmw: {}, path: 'other' }, { domain: -1, distro: '', rmw: [], path: null }, { domain: 233, distro: long, rmw: long, path: long }, { domain: 1.5, distro: '<b>x</b>', rmw: 'a b', path: ['native'] }, { domain: NaN, distro: 'a\u202eb', rmw: 'a\n', path: 1 }]) {
    const got = JSON.stringify(T.topicsOnlyOf({ ...real, ...bad }))
    check(got === empty, `ROS 2 hello: fields that are not what the protocol says are left out (${got.slice(0, 120)})`)
  }
  check(T.topicsOnlyOf({ ...real, domain: 0 }).domain === 0 && T.topicsOnlyOf({ ...real, domain: 232 }).domain === 232, 'ROS 2 hello: domain 0 and domain 232 are kept')
}

// 6s.2 how a silence is told
{
  const s = new T.BridgeSilence(0)
  const looks = (from, to) => {
    let any = false
    for (let t = from; t <= to; t += 500) any = s.silent(t) || any
    return any
  }
  check(!looks(500, 3000), 'silence: 3 s after the start nothing is said yet')
  check(s.silent(3500), 'silence: after more than 3 s without a frame it is silent')
  s.heard(3600)
  check(!looks(4000, 6500), 'silence: a frame ends it')
  check(s.silent(7000), 'silence: and it can come again')
  const busy = new T.BridgeSilence(0)
  busy.silent(500)
  check(!busy.silent(60_000), 'silence: a page that was held up for a minute does not blame the bridge')
  check(!busy.silent(60_500) && !busy.silent(63_000 - 1000) && !busy.silent(63_000), 'silence: it gives the bridge 3 s from then on')
  check(busy.silent(63_500), 'silence: and then says it')
}

// 6s.3 how late the data is. `run` plays messages of a topic: [when the bridge got it (its clock), when it is here (the page's clock)], both ms
{
  const at = (ms) => BigInt(Math.round(ms * 1000)) * 1000n
  /** One message every 50 ms for `seconds`, each `way(s)` ms under way, the bridge's clock `offset(s)` ms off; read every second. */
  const run = (d, from, seconds, way, offset, sinceMs = 0) => {
    const list = []
    for (let i = 0; i < seconds * 20; i++) {
      const sent = from + i * 50
      list.push([sent + way((sent - from) / 1000), sent + offset((sent - from) / 1000)])
    }
    list.sort((a, b) => a[0] - b[0])
    const reads = []
    let next = 0
    for (let t = from + 1000; t <= from + seconds * 1000; t += 1000) {
      while (next < list.length && list[next][0] <= t) d.came(1, at(list[next][1]), list[next++][0], sinceMs)
      reads.push(d.read(t))
    }
    return reads
  }
  const DAY = 86_400_000
  for (const [name, off] of [['an hour ahead', 3.6e6], ['20 days behind', -20 * DAY], ['set to 2026', 1.79e12]]) {
    const reads = run(new T.DataDelay(), 2 * DAY * 11, 20, () => 5, () => off)
    check(Math.max(...reads) < 100, `delay: none on a quick link when the bridge's clock is ${name} (${Math.max(...reads).toFixed(0)} ms)`)
  }
  // a link that carries 8 of 10: the messages wait longer and longer
  const slow = run(new T.DataDelay(), 1000, 30, (s) => 5 + s * 200, () => 5e8)
  check(slow[29] > 3500 && slow[29] < 6500, `delay: a link that is too slow shows, after 30 s ${slow[29].toFixed(0)} ms`)
  check(slow.every((v, i) => i === 0 || v >= slow[i - 1] - 1), 'delay: and it grows as the messages wait longer')
  const d = new T.DataDelay()
  run(d, 1000, 30, (s) => Math.min(6000, 5 + s * 300), () => 5e8)
  const after = run(d, 37_000, 5, () => 5, () => 5e8)
  check(after[1] < 100, `delay: gone within 2 s when the link is quick again (${after.map((x) => x.toFixed(0))})`)
  const crowded = run(new T.DataDelay(), 1000, 40, (s) => (s < 10 ? 4000 : s < 25 ? 5 : 5 + Math.min(5000, (s - 25) * 900)), () => 5e8)
  check(crowded[39] > 4000, `delay: a connection that begins on a crowded link learns the quick way later (${crowded[39].toFixed(0)} ms)`)
  // the bridge's clock is set while the data comes
  for (const [name, step] of [['forward by an hour', 3.6e6], ['back by an hour', -3.6e6], ['back by 5 s', -5000], ['forward by 5 s', 5000]]) {
    const reads = run(new T.DataDelay(), 1000, 30, () => 5, (s) => 5e8 + (s >= 10 ? step : 0))
    check(Math.max(...reads) < 1000, `delay: none is made up when the bridge's clock is set ${name} (${Math.max(...reads).toFixed(0)} ms)`)
  }
  // back by less than the time it is noticed after would be: the messages come every 50 ms, so 1.1 s is seen
  const little = run(new T.DataDelay(), 1000, 30, () => 5, (s) => 5e8 - (s >= 10 ? 1100 : 0))
  check(Math.max(...little) < 1000, `delay: nor when it is set back by 1.1 s (${Math.max(...little).toFixed(0)} ms)`)
  // a link that keeps the order and carries only `speed` times what comes. It stands still for 2.5 s; what waited then is truly late, also in the first look after it
  const stall = (speed, phase) => {
    const link = new T.DataDelay()
    let free = 0
    const list = Array.from({ length: 1500 }, (_, i) => {
      const sent = 1000 + phase + i * 20
      const stood = sent >= 6000 && free < 8500 ? 8500 : 0
      free = Math.max(sent, free, stood) + 20 / speed
      return [free, sent]
    })
    let next = 0
    let hidden = 0
    let said = 0
    let truth = [0, 0]
    for (let t = 2000; t <= 30_000; t += 1000) {
      let best = Infinity
      for (; next < list.length && list[next][0] <= t; next++) {
        best = Math.min(best, list[next][0] - list[next][1])
        link.came(1, at(list[next][1] + 5e8), list[next][0], 0)
      }
      const v = link.read(t)
      if (best < Infinity) truth = [truth[1], best]
      if (Math.min(...truth) <= 1500) continue
      if (v < 1000) hidden++
      else said++
    }
    return { hidden, said }
  }
  for (const speed of [1, 1.1]) {
    const all = Array.from({ length: 20 }, (_, i) => stall(speed, i))
    check(all.every((x) => x.hidden === 0 && x.said > 0), `delay: after a stall of 2.5 s on a link with ${speed} times the speed it needs, late data is always said to be late (${all.reduce((n, x) => n + x.hidden, 0)} looks hid it, ${Math.min(...all.map((x) => x.said))} or more said it)`)
  }
  // the bridge lets the topics take turns: messages of two topics that waited 0.9 s for their turn come after newer ones of a third, and that is no clock set back
  const turns = new T.DataDelay()
  const inTurn = []
  for (let i = 0; i < 600; i++) {
    const here = 1000 + i * 50
    const waits = 5 + Math.min(5000, i * 25)
    turns.came(1, at(here - waits + 5e8), here, 0)
    if (i % 10 === 0) for (const sub of [2, 3]) turns.came(sub, at(here - waits - 900 + 5e8), here + 1, 0)
    if (i % 20 === 19) inTurn.push(turns.read(here + 2))
  }
  check(Math.min(...inTurn.slice(-5)) > 4000, `delay: topics that wait for their turn do not hide it (${inTurn.slice(-5).map((x) => x.toFixed(0))} ms)`)
  // three senders on one topic: the bridge keeps the newest of each, so every 3 s one comes that is 2 s older than the message before it
  const senders = new T.DataDelay()
  const mixed = []
  for (let i = 0; i < 1200; i++) {
    const here = 1000 + i * 50
    const waits = 5 + Math.min(3000, i * 15)
    senders.came(1, at(here - waits - (i % 60 === 59 ? 2000 : 0) + 5e8), here, 0)
    if (i % 20 === 19) mixed.push(senders.read(here + 1))
  }
  check(Math.min(...mixed.slice(-40)) > 2500 && Math.max(...mixed) < 3500, `delay: nor does a slow sender of the same topic (${Math.min(...mixed.slice(-40)).toFixed(0)} to ${Math.max(...mixed).toFixed(0)} ms)`)
  // the clocks run at speeds 0.02 % apart
  const drift = run(new T.DataDelay(), 1000, 3600, () => 5, (s) => 5e8 - s * 0.2)
  check(Math.max(...drift) < 100, `delay: none after an hour of clocks that run apart (${Math.max(...drift).toFixed(0)} ms)`)
  // one late burst: nothing for 2.8 s, then what waited comes within a second, so one look sees only late messages
  const burst = run(new T.DataDelay(), 1000, 20, (s) => (s >= 10 ? Math.max(5, (12.8 + (s - 10) * 0.2 - s) * 1000) : 5), () => 5e8)
  check(Math.max(...burst) < 1000, `delay: one late burst says nothing (${Math.max(...burst).toFixed(0)} ms)`)
  // a kept (latched) message is old on purpose: two topics are shown after 8 quiet seconds, each with a message that is some seconds old
  const kept = new T.DataDelay()
  run(kept, 100_000, 5, () => 5, () => 5e8)
  const keptReads = [[2, 109_000, 113_000], [3, 109_500, 114_000]].map(([sub, received, asked]) => {
    kept.came(sub, at(5e8 + received), asked + 100, asked)
    return kept.read(asked + 200)
  })
  check(Math.max(...keptReads) < 100, `delay: a message the bridge had kept from before the page asked is not late (${keptReads.map((x) => x.toFixed(0))} ms)`)
  // one large message that is long under way: its first part tells the way
  const big = new T.DataDelay()
  for (let i = 0; i < 6; i++) {
    const sent = 1000 + i * 2500
    big.began(at(sent + 5e8), sent + 5)
    big.came(1, at(sent + 5e8), sent + 2300, 0)
    big.read(sent + 2400)
  }
  check(big.read(16_000) > 2000 && big.read(16_000) < 2600, `delay: a large message that takes 2.3 s to come is 2.3 s late (${big.read(16_000).toFixed(0)} ms)`)
  // no message any more: after 10 s there is nothing to say
  const gone = new T.DataDelay()
  run(gone, 1000, 30, (s) => 5 + s * 200, () => 5e8)
  const wasLate = gone.read(31_500) > 3000
  check(wasLate && gone.read(45_000) === 0, `delay: forgotten 10 s after the last message (${wasLate}, ${gone.read(45_000)})`)
  check(T.shownAddress('ws://r:8765/?a=1&token=s3cret&b=2') === 'ws://r:8765/?a=1&token=…&b=2' && T.shownAddress('ws://r:8765/?token=s3cret') === 'ws://r:8765/?token=…' && T.shownAddress('ws://r:8765') === 'ws://r:8765', 'an address is shown without its token')
  check([0, 999, 1000, 2999, 3000, 7000, 59_999, 1e9].map(T.lateText).join('|') === '||over 1 s|over 2 s|over 3 s|over 5 s|over 30 s|over 60 s', 'delay: said in steps')
}

// 6s.4 what the bridges tell about a topic, and rates that come only with stats
{
  const adv = T.parseServerMessage(JSON.stringify({ type: 'advertise', channels: [{ ...chan(1, '/a'), publishers: 2 }, { ...chan(2, '/b', { schema: '' }), publishers: -1, schemaError: 'x'.repeat(2000) }, { ...chan(3, '/c'), publishers: '3', schemaError: 5 }] }))
  const [a, b2, c] = adv.channels
  check(a.publishers === 2 && a.schemaError === undefined && b2.publishers === undefined && b2.schemaError.length === 300 && c.publishers === undefined && c.schemaError === undefined, 'advertise: publishers and schemaError are read only as what the protocol says, and a long reason is cut')
  const st = T.parseServerMessage('{"type":"stats","channels":[],"subscriptions":[{"id":1,"forwarded":10,"droppedByRate":2,"droppedByBytes":3,"droppedByLag":4},{"id":2,"droppedByBytes":"x"}]}')
  check(st.subscriptions[0].droppedByBytes === 3 && st.subscriptions[0].droppedByLag === 4 && st.subscriptions[1].droppedByBytes === 0 && st.subscriptions[1].droppedByLag === 0, 'stats: what the bridge left out for the byte cap and for a busy link')
}
{
  const { fake, store, snap, client } = rig({ protocols: undefined, ros2: {}, channels: [chan(1, '/a', { rateHz: 30, extra: { publishers: 1 } }), chan(2, '/b', { rateHz: 10, extra: { publishers: 1 } })] })
  const rate = (topic) => snap().channels.find((c) => c.topic === topic)?.rateHz
  store.open()
  check(await until(() => snap().state === 'ready' && snap().channels.length === 2), 'ROS 2 bridge: the workbench gets its topics')
  check(rate('/a') === undefined && rate('/b') === undefined, 'ROS 2 bridge: no rate is known before a topic is shown')
  store.show('/a')
  check(await until(() => rate('/a') === 30) && rate('/b') === undefined, 'ROS 2 bridge: the rate of the shown topic comes with the stats, and only that')
  fake.advertise([chan(1, '/a', { rateHz: 30, extra: { publishers: 2 } })])
  check(await until(() => snap().channels.find((c) => c.topic === '/a')?.publishers === 2) && rate('/a') === 30, 'ROS 2 bridge: another publisher changes the count, and the rate stays')
  fake.stats(client(), [{ id: 1, rateHz: 30 }], [{ id: 1, forwarded: 9, droppedByRate: 0, droppedByBytes: 5, droppedByLag: 6, oversize: 0 }])
  check(await until(() => snap().shown[0]?.droppedByLink === 11), 'ROS 2 bridge: messages left out for the byte cap and for a busy link are counted together')
  fake.stats(client(), [], [])
  check(await until(() => rate('/a') === undefined), 'ROS 2 bridge: a rate that is not in the stats any more is not shown any more')
  client().stats = null
  check(await until(() => rate('/a') === 30), 'ROS 2 bridge: and comes back with them')
  store.hide('/a')
  check(await until(() => rate('/a') === undefined && snap().channels.length === 2), 'ROS 2 bridge: a topic that is hidden has no rate any more, because nobody measures it')
  check(fake.badFrames().length === 0, 'ROS 2 bridge: only the five message types were sent')
  store.dispose()
}

// 6s.5 a connection that stays open and says nothing; at the same time one that has only parts of a large message, which is alive, and
// one whose large messages take 1.5 s to come, which is late
{
  const hung = rig({ ros2: {} })
  const parts = rig({ ros2: {}, channels: [chan(1, '/big', { type: 'check/Raw', schema: 'uint8[] data\n' })] })
  const slow = rig({ ros2: {}, channels: [chan(1, '/big', { type: 'check/Raw', schema: 'uint8[] data\n' })] })
  for (const r of [hung, parts, slow]) r.store.open()
  for (const r of [parts, slow]) r.store.show('/big')
  // the page's own word, for each of them: a bridge can have its subscription before the page's snapshot says "ready"
  check(await until(() => [hung, parts, slow].every((r) => r.snap().state === 'ready') && [parts, slow].every((r) => r.client()?.subs.size === 1)), 'silence: the connections are ready')
  clearInterval(parts.fake.timer) // no stats: only the parts come
  hung.fake.quiet = true
  const began = performance.now()
  const big = T.encode('uint8[] data\n', { data: new Uint8Array(65536 * 30) })
  const list = encodeParts({ sub: 1, ns: NS(1), payload: big })
  let lostAfter = 0
  let stayed = true
  let onItsWay = []
  while (performance.now() - began < 4400) {
    const part = list.shift()
    if (part) parts.fake.binary(parts.client(), part)
    if (!onItsWay.length) onItsWay = encodeParts({ sub: 1, ns: NS((performance.now() + 5e8) / 1000), payload: big.subarray(0, 65536 * 10) })
    slow.fake.binary(slow.client(), onItsWay.shift())
    if (!lostAfter && hung.snap().state === 'reconnecting') lostAfter = performance.now() - began
    stayed &&= parts.snap().state === 'ready'
    await sleep(150)
  }
  check(lostAfter > 1900 && hung.fake.sockets[0].readyState === 3, `silence: a bridge that hangs is given up on, and its socket closed (${lostAfter.toFixed(0)} ms)`)
  check(hung.snap().stateNote === 'Nothing came from it for over 3 s.', `silence: the page says why, also while it tries again (${hung.snap().stateNote})`)
  check(stayed && parts.fake.clients.length === 1, 'silence: a bridge that sends a large message in parts, and nothing else for over 4 s, is not given up on')
  check(slow.snap().delayMs > 1000 && slow.snap().delayMs < 2500, `late data: a large message that takes 1.5 s to come is late (${slow.snap().delayMs.toFixed(0)} ms)`)
  slow.store.dispose()
  hung.fake.quiet = false
  check(await until(() => hung.snap().state === 'ready' && hung.snap().channels.length === 2, 6000), 'silence: when the bridge speaks again its topics are back')
  check(hung.snap().stateNote === undefined, 'silence: and the reason is gone')
  hung.store.dispose()
  parts.store.dispose()
}

// 6s.6 late data end to end: messages stamped by a clock that is off, first on time, then waiting longer and longer
{
  const { fake, store, snap, client } = rig({ ros2: {} }, { backoff: [500] })
  store.open()
  store.show('/a')
  check(await until(() => client()?.subs.size === 1), 'late data: subscribed')
  const t0 = performance.now()
  const send = (lateMs) => fake.publish('/a', X(1), NS((performance.now() - t0 - lateMs) / 1000 + 5e6))
  for (let i = 0; i < 12; i++) {
    send(0)
    await sleep(100)
  }
  check(snap().delayMs < 1000, `late data: none while it comes on time (${snap().delayMs.toFixed(0)} ms)`)
  let late = 0
  const end = performance.now() + 9000
  for (const from = performance.now(); performance.now() < end && snap().delayMs < 1500; await sleep(100)) {
    late = performance.now() - from
    send(late)
  }
  check(snap().delayMs >= 1500 && snap().delayMs < late + 500, `late data: the page knows how old it is (${snap().delayMs.toFixed(0)} ms of ${late.toFixed(0)})`)
  fake.sockets[0].drop()
  check(await until(() => snap().state === 'reconnecting') && snap().delayMs === 0, `late data: said no more once the connection is lost (${snap().state}, ${snap().delayMs.toFixed(0)} ms)`)
  store.dispose()
}

// 6s.7 a new connection has a bridge with another clock; and a G1 frame that comes late counts like a topic
{
  const next = rig({ ros2: {} })
  next.store.open()
  next.store.show('/a')
  check(await until(() => next.client()?.subs.size === 1), 'late data, another bridge: subscribed')
  const send = (topic, behindMs) => next.fake.publish(topic, X(1), NS((performance.now() - behindMs) / 1000 + 5e6))
  send('/a', 0)
  // another topic takes the first subscription number of the next connection, so only a clock that was kept could tell them apart
  next.store.hide('/a')
  next.store.show('/b')
  check(await until(() => next.client().subs.size === 1 && next.client().subs.has(2)), 'late data, another bridge: the other topic is shown')
  send('/b', 0)
  check(await until(() => next.snap().shown[0]?.topic === '/b' && next.snap().shown[0].bytes > 0), 'late data, another bridge: its message is here')
  next.fake.sockets[0].drop()
  check(await until(() => next.fake.clients.length === 2 && next.client().subs.has(1)), 'late data, another bridge: connected again')
  const g1 = rig()
  g1.store.open()
  g1.store.show('G1 frame')
  check(await until(() => g1.snap().state === 'ready'), 'late data, G1 frame: the bridge is ready')
  const from = performance.now()
  let most = 0
  let g1Late = 0
  let g1Tick = 0
  while (performance.now() - from < 3500) {
    send('/b', 1500)
    // the frames wait longer and longer: each was read when the first one was
    g1.fake.binary(g1.client(), encodeBatch([{ sub: 0, ns: NS(from / 1000 + 5e6 + g1Tick * 1e-6), payload: g1Frame(++g1Tick) }]))
    for (const r of [next, g1]) r.fake.stats(r.client(), [], [])
    await sleep(100)
    most = Math.max(most, next.snap().delayMs)
    g1Late = g1.snap().delayMs
  }
  check(next.snap().shown[0]?.topic === '/b' && most < 1000, `late data, another bridge: its clock is 1.5 s behind that of the one before, and nothing is late (${most.toFixed(0)} ms)`)
  check(g1Late > 2000 && g1Late < 5000, `late data, G1 frame: said for it too (${g1Late.toFixed(0)} ms)`)
  next.store.dispose()
  g1.store.dispose()
}
{
  const note = (state) => (T.setTopicPose('g1', '/js', new Map([['a', 1]]), state), T.topicPoseNote('g1'))
  check(note('late') === 'Late values from topic /js' && note('live') === 'From topic /js', 'late data: the 3D view does not call late values the robot now')
  T.stopTopicPose()
}

// --- 7. the read-only promise ------------------------------------------------------------------------------------------------
{
  const all = fakes.flatMap((f) => f.allFrames())
  check(all.length > 10, 'the checks above made the page send many frames')
  check(fakes.every((f) => f.badFrames().length === 0), 'every frame the page sent, in every scenario, was one of the five allowed types')
  check(all.every((f) => !f.binary), 'and every frame was text')
  const bridgeSrc = readFileSync(new URL('src/topics/bridgeV2.ts', root), 'utf8')
  const storeSrc = readFileSync(new URL('src/topics/topicStore.ts', root), 'utf8')
  check((bridgeSrc.match(/socket\??\.send\(/g) ?? []).length === 1, 'bridgeV2.ts has exactly one place that writes to the socket')
  const sends = [...bridgeSrc.matchAll(/this\.send\(([^\n]*)\)/g)].map((m) => m[1])
  check(sends.length === 3 && sends.every((a) => /^(helloMessage\(\)|unsubscribeMessage\(\[sub\]\)|text)$/.test(a)), 'and it is fed only hello, unsubscribe and the subscribe text from wire.ts')
  check(!/JSON\.stringify/.test(bridgeSrc) && !/JSON\.stringify/.test(storeSrc), 'only wire.ts makes message text')
  check(!/['"`]publish['"`]|call_service|set_parameters/.test(bridgeSrc + storeSrc), 'no publish, service or parameter call is named in the client')
}
// the G1 constants are the codec's
{
  const codec = readFileSync(new URL('src/utils/unitreeBinaryCodec.ts', root), 'utf8')
  const len = Number(/LOW_STATE_BYTE_LENGTH\s*=\s*(\d+)/.exec(codec)?.[1])
  const tick = Number(/OFFSET_TICK\s*=\s*(\d+)/.exec(codec)?.[1])
  check(len === T.G1_FRAME_BYTES && tick === T.G1_TICK_OFFSET, 'the G1 frame length and tick offset match unitreeBinaryCodec.ts')
}


// --- 8. the browser layer: Chrome, the real worker, binary frames through Playwright's WebSocket routes -------------------------
// The test page (scripts/topics-page.ts) is served with a policy like the page's. Its socket address is not real: Playwright answers
// it with the fake bridge, so no port is opened and nothing leaves this PC.
if (process.env.TOPICS_LAYER !== 'node') {
  const { createServer } = await import('node:http')
  const { launchChrome, guardCsp } = await import('./lib-browser.mjs')
  const { attachRoute } = await import('./lib-fake-v2.mjs')
  const workerCode = await bundle('src/workers/topicWorker.ts')
  const pageCode = await bundle('scripts/topics-page.ts')
  const policy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' ws: wss: blob: data:"
  const server = createServer((req, res) => {
    const url = (req.url ?? '/').split('?')[0]
    const head = { 'Content-Security-Policy': policy }
    if (url === '/') res.writeHead(200, { ...head, 'Content-Type': 'text/html' }).end('<!doctype html><title>t</title><script type="module" src="/page.js"></script>')
    else if (url === '/page.js') res.writeHead(200, { ...head, 'Content-Type': 'text/javascript' }).end(pageCode)
    else if (url === '/worker.js') res.writeHead(200, { ...head, 'Content-Type': 'text/javascript' }).end(workerCode)
    else res.writeHead(404).end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}/`
  const WS = 'ws://bridge.test:8765/?token=abc'
  const HEADER = `================================================================================\nMSG: std_msgs/Header\nbuiltin_interfaces/Time stamp\nstring frame_id\n================================================================================\nMSG: builtin_interfaces/Time\nint32 sec\nuint32 nanosec\n`
  const JOINT = `std_msgs/Header header\nstring[] name\nfloat64[] position\nfloat64[] velocity\nfloat64[] effort\n${HEADER}`
  const jointBytes = (i) => T.encode(JOINT, { header: { stamp: { sec: 1, nanosec: 0 }, frame_id: 'base' }, name: ['a', 'b', 'c', 'd'], position: Float64Array.from([0.1, 0.2, i, 0.4]), velocity: new Float64Array(4), effort: new Float64Array(4) })
  const jointChannel = (id = 1) => ({ id, topic: '/joint', type: 'sensor_msgs/msg/JointState', schema: JOINT })
  const browser = await launchChrome('check-topics-live')
  const opened = []
  try {
    /** A fresh page on the test server. `fake` answers the bridge's address; the page's errors, dialogs and policy violations are kept. */
    const openPage = async (query, fake, { route = true } = {}) => {
      const context = await browser.newContext()
      const page = await context.newPage()
      const info = { page, context, errors: [], dialogs: 0, sockets: 0 }
      page.on('pageerror', (e) => info.errors.push(String(e)))
      page.on('dialog', (d) => {
        info.dialogs++
        d.dismiss().catch(() => undefined)
      })
      await guardCsp(page)
      if (route) {
        await page.routeWebSocket(/^ws:\/\/bridge\.test:8765\//, (ws) => {
          info.sockets++
          if (fake) attachRoute(fake, ws)
        })
      }
      await page.goto(base + query)
      opened.push(context)
      info.snap = () => page.evaluate(() => window.__snap())
      info.until = async (pred, ms = 5000) => {
        const end = Date.now() + ms
        let last
        while (Date.now() < end) {
          last = await info.snap()
          if (pred(last)) return true
          await sleep(20)
        }
        return pred(await info.snap())
      }
      return info
    }
    const clean = async (info, name) => {
      const v = await info.page.evaluate(() => window.__violations)
      check(info.errors.length === 0 && v.length === 0 && info.dialogs === 0, `${name}: no page errors, no policy violations, no dialogs (${info.errors.join('; ')} ${v.join()} ${info.dialogs})`)
    }

    // 8a. a binary frame crosses the route, byte for byte, in both directions
    {
      const info = await openPage('?open=0', null, { route: false })
      const bytes = Array.from({ length: 2092 }, (_, i) => (i * 7 + (i >> 3)) & 255)
      for (let i = 0; i < 256; i++) bytes[i] = i
      const batch = encodeBatch([{ sub: 3, ns: 123456789n, payload: Uint8Array.from(bytes.slice(0, 300)) }, { sub: 0, ns: 5n, payload: g1Frame(31337) }])
      const fromPage = []
      await info.page.routeWebSocket(/^ws:\/\/echo\.test\//, (ws) => {
        ws.send(batch)
        ws.onMessage((m) => {
          fromPage.push(typeof m === 'string' ? 'text' : Buffer.from(m))
          ws.send(m)
        })
      })
      const got = await info.page.evaluate(([u, b]) => window.__roundTrip(u, b), ['ws://echo.test/', bytes])
      check(got.length === 2 && Buffer.from(got[0]).equals(batch), 'a binary batch sent by the route reaches the page byte for byte')
      check(fromPage.length === 1 && typeof fromPage[0] !== 'string' && fromPage[0].equals(Buffer.from(bytes)), 'binary bytes sent by the page reach the route byte for byte')
      check(Buffer.from(got[1]).equals(Buffer.from(bytes)), 'and the echo comes back identical')
      const parsed = T.parseBatch(Uint8Array.from(got[0]))
      check(parsed.records.length === 2 && parsed.records[1].subscription === 0 && parsed.records[1].payload.length === 2092, 'the page-side reader reads the batch the fake made')
      await clean(info, 'binary round trip')
      await info.context.close()
    }

    // 8b. a v1 bridge: the second socket is closed and nothing was sent on it
    {
      const fake = new FakeV2Bridge({ protocols: undefined, channels: [jointChannel()] })
      fakes.push(fake)
      const info = await openPage('?ws=' + encodeURIComponent(WS), fake)
      check(await info.until((s) => s.state === 'unsupported'), 'browser, v1 bridge: state unsupported')
      check(await until(() => fake.clients[0]?.closed === true, 3000), 'browser, v1 bridge: the second socket was closed by the page')
      check(fake.allFrames().length === 0, 'browser, v1 bridge: the page sent 0 frames')
      check(info.sockets === 1 && fake.urls[0] === WS, 'browser, v1 bridge: one connection, to the same address, token included')
      await sleep(400)
      check(info.sockets === 1, 'browser, v1 bridge: no reconnect')
      await clean(info, 'v1 bridge')
      await info.context.close()
    }

    // 8c. a v2 bridge, end to end, with the real worker
    {
      const fake = new FakeV2Bridge({ protocols: [1, 2], channels: [jointChannel(), { id: 2, topic: '/x', type: 'check/X', schema: SCHEMA }] })
      fakes.push(fake)
      const info = await openPage('?ws=' + encodeURIComponent(WS), fake)
      check(await info.until((s) => s.state === 'ready' && s.channels.length === 2), 'browser, v2: ready with 2 topics')
      const client = () => fake.clients[fake.clients.length - 1]
      check(client().frames[0]?.json?.type === 'hello' && client().frames[0].json.protocol === 2, 'browser, v2: the page opens with hello, protocol 2')

      // discovery speed: 200 topics advertised at once
      const t0 = Date.now()
      fake.advertise(Array.from({ length: 200 }, (_, i) => ({ id: 100 + i, topic: `/bulk/t${i}`, type: 'check/X', schema: SCHEMA })))
      check(await info.until((s) => s.channels.length === 202, 3000), 'browser, v2: 200 more topics appear in the list')
      const found = Date.now() - t0
      console.log(`  topic list: 200 topics shown ${found} ms after the bridge advertised them`)
      check(found <= 2000, `browser, v2: the topic list shows within 2 s of the advertise (took ${found} ms)`)

      fake.binary(client(), encodeBatch([{ sub: 0, ns: 1n, payload: g1Frame(4242) }]))
      check(await info.until((s) => s.g1?.tick === 4242), 'browser, v2: the G1 frame on subscription 0 gives its tick')

      await info.page.evaluate(() => window.__store.show('/joint', 100))
      check(await until(() => client().subs.size === 1), 'browser, v2: showing a topic subscribes, at the asked rate')
      check([...client().subs.values()][0].maxHz === 100, 'browser, v2: the rate is the one asked for')
      await info.page.evaluate(() => window.__store.show('/x', 100))
      check(await until(() => client().subs.size === 2), 'browser, v2: a second topic can be shown')
      check(await info.page.evaluate(() => window.__store.plot('/x', 'x')), 'browser, v2: a field can be plotted')
      for (let i = 0; i < 30; i++) fake.publish('/x', X(i), NS(500 + i * 0.01))
      let ring = null
      for (let i = 0; i < 150 && ring?.v.length !== 30; i++) {
        ring = await info.page.evaluate(() => window.__ring('/x|x'))
        if (ring?.v.length !== 30) await sleep(30)
      }
      check(ring?.v.length === 30, `browser, v2: 30 messages make 30 plotted points (${ring?.v.length})`)
      check(ring?.v.join() === Array.from({ length: 30 }, (_, i) => i).join() && Math.abs(ring.t[29] - 500.29) < 1e-6, "browser, v2: the points are in order, with the bridge's time")

      // the real worker hands over the joints that move the 3D model, whole, message after message
      await info.page.evaluate(() => window.__store.mapJoints('/joint'))
      fake.publish('/joint', jointBytes(55), NS(550))
      check(await info.until((s) => s.joints?.positions[2] === 55), 'browser, v2: the chosen topic gives its joints')
      const moved = (await info.snap()).joints
      check(moved.topic === '/joint' && moved.names.join() === 'a,b,c,d' && moved.ns === String(NS(550)), 'browser, v2: with their names and time')
      fake.publish('/joint', jointBytes(56), NS(551))
      check(await info.until((s) => s.joints?.positions[2] === 56), 'browser, v2: and the next message moves them')
      await info.page.evaluate(() => window.__store.mapJoints(null))
      check((await info.snap()).joints === null, 'browser, v2: until the choice is taken back')

      // the topic goes away and comes back; the subscription stays
      fake.unadvertise([1])
      check(await info.until((s) => s.shown[0]?.gone === true), 'browser, v2: unadvertise marks the shown topic as gone')
      check(client().subs.size === 2 && !client().frames.some((f) => f.type === 'unsubscribe'), 'browser, v2: its subscription is kept')
      fake.advertise([jointChannel()])
      fake.publish('/joint', jointBytes(77), NS(600))
      check(await info.until((s) => s.shown[0]?.gone === false && (s.latest['/joint']?.text ?? '').includes(',77,')), 'browser, v2: it comes back and the messages resume')

      // an error becomes a note, never a dialog
      fake.error(client(), 'unknown_channel')
      check(await info.until((s) => s.notes.some((n) => /no longer has that topic/.test(n))), 'browser, v2: an error from the bridge becomes a note')

      // a record over 16 MB is dropped; the next one is kept
      fake.sendBatch(client(), [{ sub: 1, ns: NS(700), payload: new Uint8Array(16 * 1024 * 1024 + 1) }, { sub: 1, ns: NS(701), payload: jointBytes(88) }])
      check(await info.until((s) => (s.latest['/joint']?.text ?? '').includes(',88,'), 15000), 'browser, v2: after a record over 16 MB the next message still arrives')
      check((await info.page.evaluate(() => window.__oversize())) === 1, 'browser, v2: the oversize record was counted')

      // the bridge closes the connection: the page reconnects and subscribes again
      client().transport.close()
      check(await until(() => fake.clients.length === 2, 5000), 'browser, v2: the page opens a new connection after the old one was closed')
      check(await until(() => client().subs.size === 2 && [...client().subs.keys()].sort().join() === '1,2', 5000), 'browser, v2: it subscribes again, ids from 1')
      fake.publish('/joint', jointBytes(99), NS(800))
      check(await info.until((s) => (s.latest['/joint']?.text ?? '').includes(',99,')), 'browser, v2: messages arrive on the new connection')

      // hiding
      await info.page.evaluate(() => {
        window.__store.hide('/joint')
        window.__store.hide('/x')
      })
      check(await until(() => client().subs.size === 0), 'browser, v2: hiding cancels the subscriptions')
      check((await info.page.evaluate(() => window.__ring('/x|x'))) === null, 'browser, v2: and the plot is gone')
      check(fake.badFrames().length === 0, 'browser, v2: every frame the page sent was one of the five allowed types')
      await clean(info, 'v2 bridge')
      await info.context.close()
    }

    // 8d. a topic that is not listed yet is subscribed when it appears
    {
      const fake = new FakeV2Bridge({ protocols: [1, 2], channels: [jointChannel()] })
      fakes.push(fake)
      const info = await openPage('?ws=' + encodeURIComponent(WS), fake)
      await info.until((s) => s.state === 'ready')
      await info.page.evaluate(() => window.__store.show('/late', 50))
      await sleep(150)
      check(fake.clients[0].subs.size === 0, 'browser: a topic the bridge does not list is not subscribed')
      fake.advertise([{ id: 9, topic: '/late', type: 'check/X', schema: SCHEMA }])
      check(await until(() => fake.clients[0].subs.size === 1), 'browser: it is subscribed when it appears')
      await clean(info, 'late topic')
      await info.context.close()
    }

    // 8e. a worker that is slow: the page's queue stays bounded and the loss is shown
    {
      const fake = new FakeV2Bridge({ protocols: [1, 2], channels: [jointChannel()] })
      fakes.push(fake)
      const info = await openPage('?slow=300&ws=' + encodeURIComponent(WS), fake)
      await info.until((s) => s.state === 'ready')
      await info.page.evaluate(() => window.__store.show('/joint', 1000))
      await until(() => fake.clients[0].subs.size === 1)
      for (let i = 0; i < 25; i++) {
        fake.sendBatch(fake.clients[0], Array.from({ length: 40 }, (_, k) => ({ sub: 1, ns: NS(1000 + (i * 40 + k) * 0.001), payload: jointBytes(i * 40 + k) })))
        await sleep(8)
      }
      let peak = 0
      let dropped = 0
      for (let i = 0; i < 20; i++) {
        const p = await info.page.evaluate(() => window.__pending())
        peak = Math.max(peak, p.size)
        dropped = Math.max(dropped, p.dropped.reduce((a, [, n]) => a + n, 0))
        await sleep(20)
      }
      check(peak <= 512, `browser, slow worker: the page's queue stays within 512 messages (peak ${peak})`)
      check(dropped > 0 && (await info.until((s) => (s.shown[0]?.droppedByPage ?? 0) > 0)), `browser, slow worker: the loss is counted (${dropped}) and shown on the topic`)
      check(await info.until((s) => (s.latest['/joint']?.text ?? '').includes(',999,'), 8000), 'browser, slow worker: the newest message still arrives')
      await clean(info, 'slow worker')
      await info.context.close()
    }

    // 8f. no socket while the sample plays
    {
      const fake = new FakeV2Bridge({ protocols: [1, 2], channels: [jointChannel()] })
      fakes.push(fake)
      const a = await openPage('?demo=1&ws=' + encodeURIComponent(WS), fake)
      await sleep(500)
      check(a.sockets === 0 && fake.clients.length === 0 && (await a.snap()).state === 'idle', '?demo=1: 0 connections, state idle')
      await clean(a, 'demo')
      await a.context.close()
      const b2 = await openPage('?hosted=1', fake)
      await sleep(500)
      check(b2.sockets === 0 && fake.clients.length === 0, 'hosted build without ?ws=: 0 connections')
      await b2.context.close()
      const c = await openPage('?hosted=1&ws=' + encodeURIComponent(WS), fake)
      check(await c.until((s) => s.state === 'ready') && c.sockets === 1, 'hosted build with ?ws=: 1 connection')
      await clean(c, 'hosted with ws')
      await c.context.close()
    }

    // 8g. the publish guard, in the page: an attempt to publish is refused, and if it were not, the fake would see it
    {
      const fake = new FakeV2Bridge({ protocols: [1, 2], channels: [jointChannel()] })
      fakes.push(fake)
      const info = await openPage('?ws=' + encodeURIComponent(WS), fake)
      await info.until((s) => s.state === 'ready')
      const verdict = await info.page.evaluate(() => window.__tryPublish())
      await sleep(300)
      check(verdict === 'refused', `browser: the page refuses to make a publish message (${verdict})`)
      check(fake.badFrames().length === 0 && fake.allFrames().every((f) => ['hello', 'subscribe', 'unsubscribe'].includes(f.type)), 'browser: and the fake bridge saw no frame outside the allowed types')
      await info.context.close()
    }
  } finally {
    await browser.close()
    server.close()
  }
}

console.log(`topics-live: ${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
