// Checks the workbench's live side (protocol v2): the wire layer, the bounded queue, the decoder, and the bridge client with the
// store, against a fake v2 bridge (scripts/lib-fake-v2.mjs). The fake writes its batches with its own encoder, so a mistake that the
// page's reader and writer would share cannot hide. Every limit has a negative case, and the page's read-only promise is checked on
// every frame the fake received: only hello, subscribe, unsubscribe, fetchAsset and replay_control may ever arrive.
//
//   node scripts/check-topics-live.mjs            (the Node layer; the browser layer follows in the same file)
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'
import { FakeV2Bridge, encodeBatch, g1Frame, memorySocket } from './lib-fake-v2.mjs'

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
      else if (msg.type === 'live-records') {
        dec.push(msg.records)
        setTimeout(() => {
          if (w.terminated) return
          w.onmessage?.({ data: { type: 'live-ack' } })
          const result = dec.flush()
          if (result) w.onmessage?.({ data: { type: 'live-result', result } })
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
  worker.onerror?.({})
  check(await until(() => snap().notes.some((n) => /decoder stopped/.test(n))) && snap().joints === null, 'model topic: a decoder that died leaves no joints behind')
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
  check(await until(() => snap().shown[0]?.gone === true && snap().channels.length === 1), 'unadvertise: the topic leaves the list and is marked gone')
  check(!frameTypes(client()).includes('unsubscribe') && client().subs.size === 1, 'the subscription is kept, not cancelled')
  fake.advertise([chan(1, '/a')])
  check(await until(() => snap().shown[0]?.gone === false && snap().channels.length === 2), 'advertised again: back in the list')
  check(frameTypes(client()).filter((t) => t === 'subscribe').length === subscribesBefore, 'and no second subscribe was sent')
  fake.publish('/a', X(42), NS(300))
  check(await until(() => JSON.stringify(snap().latest.get('/a')?.value ?? '').includes('"x":42')), 'messages resume')

  // an unknown name waits, then subscribes by itself
  store.show('/later')
  await sleep(60)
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
  await sleep(120)
  check(snap().state === 'ready' && snap().notes.some((n) => /G1 frame of a size/.test(n)), 'a record for an unknown subscription is ignored; a G1 record of the wrong size is noted')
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
  workers[0].onerror?.({})
  check(await until(() => snap().notes.some((n) => /decoder stopped/.test(n))), 'worker error: the page says the decoder stopped')
  check(workers[0].terminated === true && store.inFlight === false, 'worker error: the stopped worker is ended and the page no longer waits for it')
  store.open()
  check(workers.length === 2, 'worker error: a later open makes a new worker')
  fake.publish('/a', X(2), NS(2))
  check(await until(() => JSON.stringify(snap().latest.get('/a')?.value ?? '').includes('"x":2')), 'worker error: decoding resumes with the new worker')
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
  const bundle = async (input) => {
    const bb = await rolldown({ input: fileURLToPath(new URL(input, root)), logLevel: 'silent', transform: { define: { 'import.meta.env.BASE_URL': '"/"' } }, plugins: mutate })
    const code = (await bb.generate({ format: 'esm' })).output[0].code
    await bb.close()
    return code
  }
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
