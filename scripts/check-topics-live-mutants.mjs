// Negative tests for check-topics-live.mjs: breaks one rule of the page's source at a time and expects the checks to notice. A mutant
// that survives means a rule has no check behind it.
//
//   node scripts/check-topics-live-mutants.mjs
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('check-topics-live.mjs', import.meta.url))
const MUTANTS = [
  ['the send guard (any type may be sent)', 'wire.ts', '!allowed.has(message.type)', 'false'],
  ['the 4096-byte client limit', 'wire.ts', 'new TextEncoder().encode(text).length > WIRE.clientMessage', 'false'],
  ['bytes after the last record are accepted', 'wire.ts', 'if (at !== buf.length)', 'if (false)'],
  ['a record over 16 MB is kept', 'wire.ts', 'if (length > LIMITS.record) oversize.push', 'if (false) oversize.push'],
  ['a channel with a huge schema is kept', 'wire.ts', 'if (schema.length > LIMITS.schemaText) return null', ''],
  ['the per-subscription bound', 'pending.ts', 'while (list.length > PENDING.perSubscription)', 'while (false)'],
  ['the byte bound', 'pending.ts', 'while (this.held > PENDING.bytes)', 'while (false)'],
  ['a v1 bridge is used as if it were v2', 'bridgeV2.ts', "if (!m.protocols.includes(2)) return this.unsupported(", "if (false) return this.unsupported("],
  ['a socket is opened in sample mode', 'bridgeV2.ts', 'if (this.o.allowed && !this.o.allowed())', 'if (false)'],
  ['unadvertise cancels the subscription', 'bridgeV2.ts', 'for (const id of m.ids) this.channels.delete(id)', 'for (const id of m.ids) { this.channels.delete(id); this.active.clear(); this.subByTopic.clear() }'],
  ['subscription ids are not restarted on a new connection', 'bridgeV2.ts', 'this.nextId = 1\n    this.g1Frames = 0', 'this.g1Frames = 0'],
  ['every G1 frame is kept', 'bridgeV2.ts', 'else if (this.g1Frames === 1)', 'else'],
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
  ['a decoder that died keeps the joints', 'topicStore.ts', 'this.joints = null\n        this.note(', 'this.note('],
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
const queue = [...MUTANTS]
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (let m = queue.shift(); m; m = queue.shift()) await tryMutant(m)
  }),
)
console.log(`topics-live mutants: ${MUTANTS.length - survivors} of ${MUTANTS.length} caught`)
if (survivors) process.exit(1)
