// Negative tests for check-topics-live.mjs: breaks one rule of the page's source at a time and expects the checks to notice. A mutant
// that survives means a rule has no check behind it.
//
//   node scripts/check-topics-live-mutants.mjs            (words of a name run only the mutants with them: ... mutants.mjs jump)
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('check-topics-live.mjs', import.meta.url))
const MUTANTS = [
  ['the send guard (any type may be sent)', 'wire.ts', '!allowed.has(message.type)', 'false'],
  ['the 4096-byte client limit', 'wire.ts', 'new TextEncoder().encode(text).length > WIRE.clientMessage', 'false'],
  ['bytes after the last record are accepted', 'wire.ts', 'if (at !== buf.length)', 'if (false)'],
  ['a record over 16 MB is kept', 'wire.ts', 'if (length > LIMITS.record) oversize.push', 'if (false) oversize.push'],
  ['a channel with a huge schema is kept', 'wire.ts', 'if (schema.length > LIMITS.schemaText) return null', ''],
  ['parts: a gap is accepted', 'wire.ts', '|| m.got !== p.offset) {', ') {'],
  ['parts: a part of another subscription is joined', 'wire.ts', '|| m.subscription !== p.subscription', ''],
  ['parts: a part of another message is joined', 'wire.ts', '|| m.receiveNs !== p.receiveNs', ''],
  ['parts: a whole length that changes is accepted', 'wire.ts', '|| m.whole !== p.whole', ''],
  ['parts: a wrong size is accepted', 'wire.ts', '|| bytes.length !== Math.min(WIRE.partBytes, whole - offset)', ''],
  ['parts: any offset is accepted', 'wire.ts', '|| offset % WIRE.partBytes !== 0', ''],
  ['parts: a message over 16 MB is joined', 'wire.ts', 'if (p.whole > LIMITS.record) throw', 'if (false) throw'],
  ['parts: 16 MB are taken when they are announced', 'wire.ts', 'got: 0, bytes: [] }', 'got: 0, bytes: [new Uint8Array(p.whole).subarray(0, 0)] }'],
  ['parts: joined in the wrong place', 'wire.ts', 'payload.set(b, at)\n      at += b.length', 'payload.set(b, 0)\n      at += b.length'],
  ['parts: an unknown subscription disturbs the current message', 'bridgeV2.ts', 'if (!a) return // on its way when the page unsubscribed\n', 'if (!a) return void this.joiner.add(part)\n'],
  ['parts: half a message survives unsubscribe', 'bridgeV2.ts', 'this.statsBySub.delete(sub)\n    this.joiner.forget(sub)', 'this.statsBySub.delete(sub)'],
  ['parts: half a message survives a new type', 'bridgeV2.ts', 'this.joiner.forget(sub) // half', '// half'],
  ['parts: half a message survives a lost connection', 'bridgeV2.ts', 'this.joiner.forget()\n', ''],
  ['parts: a gap is not noted', 'bridgeV2.ts', "if (!this.warnedBatch) this.o.events.note(e instanceof WireError ? e.message : 'The bridge sent a damaged message.')", ''],
  ['plot: a message that comes late empties it', 'fieldRing.ts', 'if (t < this.last - LATE_S)', 'if (t < this.last)'],
  ['plot: a clock that is set back stops it', 'fieldRing.ts', 'if (t < this.last - LATE_S) this.clear()', ''],
  ['plot: a late point is drawn', 'fieldRing.ts', 'if (t - this.last < MIN_GAP_S)', 'if (t >= this.last && t - this.last < MIN_GAP_S)'],
  ['the per-subscription bound', 'pending.ts', 'while (list.length > PENDING.perSubscription)', 'while (false)'],
  ['the byte bound', 'pending.ts', 'while (this.held > PENDING.bytes)', 'while (false)'],
  ['a v1 bridge is used as if it were v2', 'bridgeV2.ts', "if (!m.protocols.includes(2)) return this.unsupported(", "if (false) return this.unsupported("],
  ['a socket is opened in sample mode', 'bridgeV2.ts', 'if (this.o.allowed && !this.o.allowed())', 'if (false)'],
  ['unadvertise cancels the subscription', 'bridgeV2.ts', 'for (const id of m.ids) if (id !== WIRE.g1) this.channels.delete(id)', 'for (const id of m.ids) { if (id !== WIRE.g1) this.channels.delete(id); this.active.clear(); this.subByTopic.clear() }'],
  ['subscription ids are not restarted on a new connection', 'bridgeV2.ts', 'this.nextId = 1\n    this.g1Frames = 0', 'this.g1Frames = 0'],
  ['every G1 frame is kept', 'bridgeV2.ts', 'if (this.g1Frames === 1) this.o.events.g1Frame', 'this.o.events.g1Frame'],
  ['G1 topic: the motors are read 4 bytes too far', 'unitreeBinaryCodec.ts', 'OFFSET_MOTOR_STATE_ARRAY = 72', 'OFFSET_MOTOR_STATE_ARRAY = 76'],
  ['G1 topic: the bridge is asked for id 0', 'bridgeV2.ts', 'c.id === WIRE.g1 || this.subByTopic', 'this.subByTopic'],
  ['G1 topic: the last frame before it was shown is lost', 'bridgeV2.ts', 'if (!last || last.handedOn', 'if (true || last.handedOn'],
  ['G1 topic: hidden and shown again, the frame is not sent again', 'bridgeV2.ts', 'this.g1Last.handedOn = false', 'this.g1Last.handedOn = true'],
  ['G1 topic: decoded while nobody shows it', 'bridgeV2.ts', 'const handedOn = this.wanted.has(G1_CHANNEL.topic)', 'const handedOn = true'],
  ['G1 topic: another robot type keeps the old joints', 'bridgeV2.ts', 'if (modeMachine === this.g1Mode) return', 'if (this.g1Mode !== null) return'],
  ['G1 topic: a bridge may list id 0', 'bridgeV2.ts', 'c.id === WIRE.g1 || c.topic === G1_CHANNEL.topic', 'c.topic === G1_CHANNEL.topic'],
  ['G1 topic: a bridge may take id 0 away', 'bridgeV2.ts', 'if (id !== WIRE.g1) this.channels.delete(id)', 'this.channels.delete(id)'],
  ['G1 topic: a bridge may take its name', 'bridgeV2.ts', 'c.id === WIRE.g1 || c.topic === G1_CHANNEL.topic', 'c.id === WIRE.g1'],
  ['G1 topic: a position is invented', 'g1Frame.ts', 'Number.isNaN(basePose.x)', 'false'],
  ['G1 topic: a damaged frame is shown', 'g1Frame.ts', 'decodeLowState(buffer, s, true,', 'decodeLowState(buffer, s, false,'],
  ['the topic list survives a lost connection', 'bridgeV2.ts', 'what the bridge listed belongs to the connection that ended\n    this.resetSession()', 'x'],
  ['the hello timer is dropped when the bridge hello arrives', 'bridgeV2.ts', 'this.helloTimer = setTimeout(() => this.lost(gen, true), this.o.helloTimeoutMs ?? 5000)\n      return', 'return'],
  ['an unsupported_protocol error at the handshake is only a note', 'bridgeV2.ts', "if (!this.welcomed && m.code === 'unsupported_protocol')", 'if (false)'],
  ['one message per subscription is kept over the byte bound', 'pending.ts', 'if (l.length > 0 && (!worst', 'if (false && (!worst'],
  ['the worker is fed while it is busy', 'topicStore.ts', 'if (this.inFlight || !this.worker', 'if (!this.worker'],
  ['every inspected message is decoded, not the newest', 'liveDecoder.ts', 'lastOf.get(r.channelId) === i', 'true'],
  ['only the newest message moves the 3D model', 'liveDecoder.ts', 'const joints = r.channelId === this.jointChannel', 'const joints = r.channelId === this.jointChannel && lastOf.get(r.channelId) === i'],
  ['joints that are no longer sent stay for ever', 'liveDecoder.ts', 'if (ns - j.ns > JOINT_GONE_NS)', 'if (false)'],
  ['the number of joints has no bound', 'liveDecoder.ts', '|| this.joints.size < MAPPING_LIMITS.joints', '|| true'],
  ['joints read with an old schema are kept', 'liveDecoder.ts', 'if (id === this.jointChannel) this.forgetJoints()', ''],
  ['an id handed to another topic still moves the model', 'liveDecoder.ts', 'if (id === this.jointChannel) this.setJoints(null)', ''],
  ['choosing another topic keeps the joints of the old one', 'topicStore.ts', 'this.jointTopic = topic\n    this.joints = null', 'this.jointTopic = topic'],
  ['a topic that left the list keeps its joints', 'topicStore.ts', 'if (!list.some((c) => c.topic === this.jointTopic)) this.joints = null', ''],
  ['a decoder that died keeps the joints', 'topicStore.ts', 'this.joints = null\n        // in the middle', '// in the middle'],
  ['a result from before a jump is used', 'topicStore.ts', 'if (reply.epoch !== this.epoch) return', ''],
  ['an acknowledgement from before a jump is ignored', 'topicStore.ts', "if (reply.type === 'live-ack') {", "if (reply.type === 'live-ack') {\n      if (reply.epoch !== this.epoch) return"],
  ['the decoder is not reset at a jump', 'topicStore.ts', "this.worker?.postMessage({ type: 'live-reset', epoch: this.epoch })", ''],
  ['a jump keeps the old points', 'topicStore.ts', 'for (const key of this.rings.keys()) this.rings.peek(key)?.clear()', ''],
  ['a jump keeps the error counts', 'topicStore.ts', 'this.errorCount.clear()\n    this.pending.take()', 'this.pending.take()'],
  ['nothing is held back during a jump', 'topicStore.ts', 'this.held = { latest: new Map(), joints: null }', ''],
  ['a topic hidden during a jump comes back', 'topicStore.ts', 'new Map([...held.latest].filter(([topic]) => this.shown.has(topic)))', 'held.latest'],
  ['joints of a topic no longer chosen come back after a jump', 'topicStore.ts', 'held.joints && held.joints.topic === this.jointTopic', 'held.joints'],
  ['a dead decoder counts as idle', 'topicStore.ts', 'return this.worker !== null && !this.inFlight', 'return !this.inFlight'],
  ['a missing decoder file reads as a crash', 'topicStore.ts', "workerFailure(e as Event) === 'crashed'", 'true'],
  ['a late answer about the decoder file is shown', 'topicStore.ts', 'if (this.failed !== w) return', ''],
  ['the message about the decoder stays after a restart', 'topicStore.ts', 'this.failed = null\n    this.decoderStopped = null', 'this.failed = null'],
  ['the source is not told that the decoder died', 'topicStore.ts', 'this.stoppedListener?.()', ''],
  ['the source is not told that the store is idle', 'topicStore.ts', 'if (this.idle()) this.idleListener?.()', ''],
  ['the source is told of idle too early', 'topicStore.ts', 'if (this.idle()) this.idleListener?.()', 'this.idleListener?.()'],
  ['a dead decoder in a jump leaves the old messages', 'topicStore.ts', 'if (this.held) this.latest.clear()', ''],
  ['plotting a field does not read the past again', 'topicStore.ts', 'else this.syncWorker()\n    if (!same) this.source.refresh?.()', 'else this.syncWorker()'],
  ['choosing the topic for the model does not read the past again', 'topicStore.ts', 'if (topic !== null) this.source.refresh?.()', ''],
  ['the decoder keeps the joints at a reset', 'liveDecoder.ts', 'this.decodedCount = 0\n    this.forgetJoints()', 'this.decodedCount = 0'],
  ['the decoder keeps the newest messages at a reset', 'liveDecoder.ts', 'reset(): void {\n    this.newest.clear()', 'reset(): void {'],
  ['the decoder keeps the points at a reset', 'liveDecoder.ts', 'this.newest.clear()\n    this.pts.clear()\n    this.errs.clear()\n    this.decodedCount = 0\n    this.forgetJoints', 'this.newest.clear()\n    this.errs.clear()\n    this.decodedCount = 0\n    this.forgetJoints'],
  ['playback: one step of the clock has no upper bound', 'recordingClock.ts', 'Math.min(MAX_STEP_MS, Math.max(0, wallMs - s.lastMs))', 'Math.max(0, wallMs - s.lastMs)'],
  ['playback: the clock runs past what was read', 'recordingClock.ts', 'if (to <= limitNs) return', 'if (true) return'],
  ['playback: time the limit cut off is lost', 'recordingClock.ts', 'return { ...s, positionNs: limitNs, lastMs: wallMs - (stepMs - usedMs) }', 'return { ...s, positionNs: limitNs, lastMs: wallMs }'],
  ['playback: the first step counts the time before it', 'recordingClock.ts', 'if (s.lastMs === null) return { ...s, lastMs: wallMs }', 'if (s.lastMs === null) return { ...s, lastMs: wallMs, positionNs: s.positionNs + 200000000n }'],
  ['playback: messages are handed on before their time', 'recordingSource.ts', 'if (r.receiveNs > upToNs || (batch', 'if ((batch'],
  ['playback: messages are handed on while the decoder is busy', 'recordingSource.ts', 'if (!this.o.hooks.idle()) return\n    const batch', 'const batch'],
  ['playback: the clock runs on while the decoder is busy', 'recordingSource.ts', 'if (!behind && hooks.idle()) {', 'if (true) {'],
  ['playback: a batch has no message bound', 'recordingSource.ts', 'this.queue.length && batch.length < PLAYBACK.batchMessages', 'this.queue.length'],
  ['playback: a batch has no byte bound', 'recordingSource.ts', '(batch.length > 0 && bytes + r.payload.length > PLAYBACK.batchBytes)', 'false'],
  ['playback: topics are not thinned', 'recordingSource.ts', '} else if (w.gate.passes(t)) {', '} else {'],
  ['playback: a jittery topic loses messages to the thinning', 'recordingSource.ts', 'const early = this.periodS / 10', 'const early = 0'],
  ['playback: the window is not thinned', 'recordingSource.ts', 'if (j.gates.get(topic)?.passes(-t)) j.parts.push', 'j.parts.push'],
  ['playback: the window is read forwards', 'recordingSource.ts', 'channelIds, back: true })', 'channelIds })'],
  ['playback: the window has no byte cap', 'recordingSource.ts', 'const tooMuch = j.bytes >= PLAYBACK.windowBytes', 'const tooMuch = false'],
  ['playback: the window has no time cap', 'recordingSource.ts', '|| this.now() - j.sinceMs >= PLAYBACK.windowMs', ''],
  ['playback: a cut window says nothing', 'recordingSource.ts', '    if (cut) {', '    if (false) {'],
  ['playback: a jump does not reset the store', 'recordingSource.ts', 'this.o.hooks.reset()\n', ''],
  ['playback: a jump does not settle the store', 'recordingSource.ts', 'this.jumping = null\n      hooks.settle()', 'this.jumping = null'],
  ['playback: an answer from before a jump is used', 'recordingSource.ts', "reply.type === 'batch' && reply.id === this.pending", "reply.type === 'batch'"],
  ['playback: a failure of an old read stops playback', 'recordingSource.ts', 'reply.id !== undefined && reply.id === this.pending', 'reply.id !== undefined'],
  ['playback: a jump may leave the recording', 'recordingSource.ts', 'ns < this.startNs ? this.startNs : ns > this.endNs ? this.endNs : ns', 'ns'],
  ['playback: every wish reads the window again', 'recordingSource.ts', 'queueMicrotask(() => {\n      if (this.refreshAsked && !this.closed) this.jump(this.build().positionNs)\n    })', 'this.jump(this.build().positionNs)'],
  ['playback: a jump stops playing', 'recordingSource.ts', 'this.playing = wasPlaying', 'this.playing = false'],
  ['playback: closing leaves the timer', 'recordingSource.ts', 'if (this.closed) return\n    this.halt()\n    this.closed = true', 'if (this.closed) return\n    this.closed = true'],
  ['playback: the read-ahead has no byte bound', 'recordingSource.ts', 'if (this.queueBytes >= PLAYBACK.aheadBytes && this.clock.positionNs < this.reachedNs) return', ''],
  ['playback: a full read-ahead at one and the same time stops for ever', 'recordingSource.ts', 'this.queueBytes >= PLAYBACK.aheadBytes && this.clock.positionNs < this.reachedNs', 'this.queueBytes >= PLAYBACK.aheadBytes'],
  ['playback: the listeners hear of every tick', 'recordingSource.ts', 'this.now() - this.toldMs < PLAYBACK.notifyMs', 'false'],
  ['playback: the listeners hear of a jump late', 'recordingSource.ts', 'this.changed(true)', 'this.changed()'],
  ['playback: a jump is allowed while the file is scanned', 'recordingSource.ts', 'this.closed || this.scanning !== null) return', 'this.closed) return'],
  ['playback: the end of a scan does not read the window again', 'recordingSource.ts', 'if (finished || untouched', 'if (untouched'],
  ['playback: slowness is not noticed', 'recordingSource.ts', 'overMs * this.clock.speed * SLOW_BELOW', '-1'],
  ['playback: play at the end does not start again', 'recordingSource.ts', 'if (again) this.jump(this.startNs)', ''],
  ['playback: a dead decoder does not stop it', 'recordingSource.ts', 'this.stopped = true\n      this.halt()', 'this.halt()'],
  ['playback: a hidden topic is still handed on', 'recordingSource.ts', 'if (topic === undefined || this.wanted.get(topic)?.id !== r.subscription) continue', 'if (topic === undefined) continue'],
  ['playback: channels of another type are mixed in', 'recordingSource.ts', 'const joined = all.filter((c) => sameKind(c, best))', 'const joined = all'],
  ['playback: a longer window is not read', 'recordingSource.ts', 'if (longer) this.refresh()', ''],
  ['playback: a read error leaves the note after Play', 'recordingSource.ts', 'if (this.failed) this.note = null\n', ''],
  ['playback: a read error leaves the store waiting', 'recordingSource.ts', 'this.o.hooks.settle()\n    }\n    this.note = message', '}\n    this.note = message'],
  ['playback: a read error throws away the good part of the window', 'recordingSource.ts', 'if (parts?.length) {', 'if (false) {'],
  ['playback: a read error inside the window leaves it playing', 'recordingSource.ts', 'this.playing = false\n      this.stopTimer()\n      this.windowRead', 'this.windowRead'],
  ['playback: hiding a topic does not try a refused read again', 'recordingSource.ts', 'if (this.wanted.delete(topic) && this.failed) this.refresh()', 'this.wanted.delete(topic)'],
  ['playback: hiding any topic reads the window again', 'recordingSource.ts', 'if (this.wanted.delete(topic) && this.failed)', 'if (this.wanted.delete(topic))'],
  ['playback: an earlier beginning is not shown', 'recordingSource.ts', 'finished || untouched ||', 'finished ||'],
  ['playback: the same beginning again reads the window again', 'recordingSource.ts', ' && startNs !== this.startNs)', ')'],
  ['worker: an error throws away the messages before it', 'topicWorker.ts', 'if (messages.length === 0) throw error', 'throw error'],
  ['worker: asking for more after an error starts the file over', 'topicWorker.ts', 'if (r.fromNs === undefined && broken) throw broken.error', ''],
  ['worker: an error is for ever', 'topicWorker.ts', 'ended = null\n      broken = null', 'ended = null\n      if (broken) throw broken.error'],
  ['silence: a frame does not count as a sign of life', 'silence.ts', 'heard(nowMs: number): void {\n    this.heardMs = nowMs', 'heard(nowMs: number): void {\n    void nowMs'],
  ['silence: a page that was held up blames the bridge', 'silence.ts', 'if (nowMs - this.lookedMs > LATE_LOOK_MS) this.heardMs = nowMs', ''],
  ['silence: parts of a large message do not count', 'bridgeV2.ts', 'this.silence.heard(performance.now())\n', "if (typeof data === 'string') this.silence.heard(performance.now())\n"],
  ['silence: nobody looks', 'bridgeV2.ts', 'if (this.silence.silent(performance.now())) this.lost(', 'if (false) this.lost('],
  ['silence: the reason is lost when it tries again', 'bridgeV2.ts', "'reconnecting', this.lostNote)\n    const gen", "'reconnecting')\n    const gen"],
  ['stats: an advertise without a rate forgets the rate', 'bridgeV2.ts', 'if (c.rateHz === undefined) c.rateHz = this.channels.get(c.id)?.rateHz', ''],
  ['stats: a topic that is not measured keeps its old rate', 'bridgeV2.ts', 'for (const c of this.channels.values()) c.rateHz = rates.get(c.id)', 'for (const c of this.channels.values()) c.rateHz = rates.get(c.id) ?? c.rateHz'],
  ['stats: messages left out for a busy link are not counted', 'topicStore.ts', '(s?.droppedByBytes ?? 0) + (s?.droppedByLag ?? 0)', '(s?.droppedByBytes ?? 0)'],
  ['stats: messages left out for the byte cap are not counted', 'topicStore.ts', '(s?.droppedByBytes ?? 0) + (s?.droppedByLag ?? 0)', '(s?.droppedByLag ?? 0)'],
  ['advertise: a reason of any length is kept', 'wire.ts', 'text(v.schemaError, 300)', 'v.schemaError'],
  ['advertise: any number of publishers is kept', 'wire.ts', 'if (isId(v.publishers)) info.publishers = v.publishers', 'info.publishers = v.publishers as number'],
  ["delay: the bridge's clock is taken for the page's", 'dataDelay.ts', 'if (this.base === null || way < this.base) this.base = way', 'this.base ??= way'],
  ["delay: a clock that is set back counts as late", 'dataDelay.ts', 'way - before.way > nowMs - before.atMs + STEP_MS', 'false'],
  ['delay: clocks that run apart count as late', 'dataDelay.ts', 'const DRIFT = 0.0005', 'const DRIFT = 0'],
  ['delay: a stall counts as a clock that is set back', 'dataDelay.ts', 'nowMs - before.atMs + STEP_MS', 'STEP_MS'],
  ['delay: one old message counts as a clock that is set back', 'dataDelay.ts', 'if (!before.jumped) {', 'if (false) {'],
  ['delay: the topics are compared with each other', 'dataDelay.ts', 'this.before.get(subscription)', '[...this.before.values()].sort((a, b) => b.atMs - a.atMs)[0]'],
  ['delay: the clock of the last bridge is kept', 'bridgeV2.ts', 'this.delay = new DataDelay()\n    this.sentHello', 'this.sentHello'],
  ['delay: a late G1 frame does not count', 'bridgeV2.ts', 'this.delay.came(WIRE.g1, r.receiveNs, nowMs, this.welcomedMs)', ''],
  ['delay: one late burst counts', 'dataDelay.ts', 'Math.min(best, this.last?.best ?? 0)', 'best'],
  ['delay: a kept message counts as late', 'dataDelay.ts', 'if (nowMs - delay < sinceMs) return', ''],
  ['delay: the time a large message takes to come does not count', 'bridgeV2.ts', 'if (part.offset === 0) this.delay.began(part.receiveNs, nowMs)', ''],
  ['delay: never forgotten', 'dataDelay.ts', 'nowMs - this.last.atMs > FORGET_MS', 'false'],
  ['delay: the page is not told', 'bridgeV2.ts', 'this.o.events.delay?.(this.delay.read(performance.now()))', ''],
  ['delay: kept on a new connection', 'topicStore.ts', 'this.delayMs = 0\n', ''],
  ['late values are said to come from the topic now', 'topicPose.ts', "pose.state === 'late' ? 'Late values from topic' : ", ''],
  ['ROS 2 hello: any source is one', 'ros2Bridge.ts', "if (hello.source !== 'ros2') return null", ''],
  ['ROS 2 hello: any domain is shown', 'ros2Bridge.ts', 'domain >= 0 && domain <= 232', 'true'],
  ['ROS 2 hello: any text is shown', 'ros2Bridge.ts', '/^[A-Za-z0-9_.-]{1,64}$/.test(v)', 'true'],
]

/** One run of the checks with a broken page. */
function run(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [script], { env, timeout: 120000 })
    let text = ''
    p.stdout.on('data', (d) => (text += d))
    p.stderr.on('data', (d) => (text += d))
    p.on('close', (status) => resolve({ status, text }))
  })
}

let survivors = 0
async function tryMutant([what, file, from, to]) {
  // the Node layer is quick and catches most; the send guard also has to be caught in the browser, where the page itself tries to publish
  const guard = from === '!allowed.has(message.type)'
  const env = { ...process.env, TOPICS_MUTANT: JSON.stringify({ file, from, to }), TOPICS_LAYER: guard ? '' : 'node' }
  const { status, text } = await run(env)
  if (/the mutant does not apply/.test(text)) {
    console.error(`MUTANT DOES NOT APPLY: ${what}`)
    survivors++
  } else if (status === 0) {
    console.error(`SURVIVED: ${what}`)
    survivors++
  } else if (guard && !/^FAIL: browser:/m.test(text)) {
    console.error(`NOT CAUGHT IN THE BROWSER: ${what}`)
    survivors++
  } else {
    const fails = (text.match(/^FAIL:/gm) ?? []).length
    console.log(`caught (${fails || 'crash'}): ${what}`)
  }
}
// a run mostly waits, so a few go side by side
const asked = process.argv.slice(2)
const chosen = asked.length ? MUTANTS.filter(([what]) => asked.some((a) => what.includes(a))) : MUTANTS
const queue = [...chosen]
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let m = queue.shift(); m; m = queue.shift()) await tryMutant(m)
  }),
)
console.log(`topics-live mutants: ${chosen.length - survivors} of ${chosen.length} caught`)
if (survivors || chosen.length === 0) process.exit(1)
