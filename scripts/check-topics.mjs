// Checks the workbench's pure logic on real message bytes: ROS 2 messages are written with the CDR writer, then decoded, folded,
// searched and plotted back through src/topics. Every limit has a negative case (a lying length, a cut-short record, a type that
// nests too deep, an encoding ROCO does not read). Bundles the sources with rolldown in memory, like check-timeline.mjs.
//
//   node scripts/check-topics.mjs
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'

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

const b = await rolldown({ input: fileURLToPath(new URL('scripts/topics-harness.ts', root)), logLevel: 'silent' })
const { output } = await b.generate({ format: 'esm' })
await b.close()
const code = output[0].code
const T = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))

// --- the schemas, as a ROS 2 recording or the bridge would carry them -------------------------------------------------------
const SEP = '================================================================================\n'
const HEADER = `${SEP}MSG: std_msgs/Header\nbuiltin_interfaces/Time stamp\nstring frame_id\n${SEP}MSG: builtin_interfaces/Time\nint32 sec\nuint32 nanosec\n`
const VEC = (n) => `${SEP}MSG: geometry_msgs/${n}\nfloat64 x\nfloat64 y\nfloat64 z\n`
const QUAT = `${SEP}MSG: geometry_msgs/Quaternion\nfloat64 x\nfloat64 y\nfloat64 z\nfloat64 w\n`
const JOINT = `std_msgs/Header header\nstring[] name\nfloat64[] position\nfloat64[] velocity\nfloat64[] effort\n${HEADER}`
const IMU = `std_msgs/Header header\ngeometry_msgs/Quaternion orientation\nfloat64[9] orientation_covariance\ngeometry_msgs/Vector3 angular_velocity\nfloat64[9] angular_velocity_covariance\ngeometry_msgs/Vector3 linear_acceleration\nfloat64[9] linear_acceleration_covariance\n${HEADER}${QUAT}${VEC('Vector3')}`
const ODOM = `std_msgs/Header header\nstring child_frame_id\ngeometry_msgs/PoseWithCovariance pose\ngeometry_msgs/TwistWithCovariance twist\n${HEADER}${SEP}MSG: geometry_msgs/PoseWithCovariance\ngeometry_msgs/Pose pose\nfloat64[36] covariance\n${SEP}MSG: geometry_msgs/Pose\ngeometry_msgs/Point position\ngeometry_msgs/Quaternion orientation\n${VEC('Point')}${QUAT}${SEP}MSG: geometry_msgs/TwistWithCovariance\ngeometry_msgs/Twist twist\nfloat64[36] covariance\n${SEP}MSG: geometry_msgs/Twist\ngeometry_msgs/Vector3 linear\ngeometry_msgs/Vector3 angular\n${VEC('Vector3')}`
const CUSTOM = `my_pkg/Inner[] items\nuint8[] blob\nint64 big\nbool ok\n${SEP}MSG: my_pkg/Inner\nstring name\nfloat32 v\n`
const chan = (id, topic, type, schema, over = {}) => ({ id, topic, type, schema, schemaEncoding: 'ros2msg', encoding: 'cdr', ...over })
const stamp = { sec: 1700000000, nanosec: 250000000 }

const names = Array.from({ length: 29 }, (_, i) => `joint_${i}`)
const jointMsg = { header: { stamp, frame_id: 'base' }, name: names, position: Float64Array.from(names, (_, i) => i * 0.1), velocity: new Float64Array(29), effort: Float64Array.from(names, (_, i) => -i) }
const imuMsg = { header: { stamp, frame_id: 'imu' }, orientation: { x: 0, y: 0, z: 0.5, w: 0.5 }, orientation_covariance: new Float64Array(9).fill(0.01),
  angular_velocity: { x: 0.1, y: 0.2, z: 0.3 }, angular_velocity_covariance: new Float64Array(9), linear_acceleration: { x: 0, y: 0, z: 9.81 }, linear_acceleration_covariance: new Float64Array(9) }
const odomMsg = { header: { stamp, frame_id: 'odom' }, child_frame_id: 'base_link',
  pose: { pose: { position: { x: 1, y: 2, z: 3 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }, covariance: Float64Array.from({ length: 36 }, (_, i) => i) },
  twist: { twist: { linear: { x: 0.5, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0.1 } }, covariance: new Float64Array(36) } }
const customMsg = { items: [{ name: 'a', v: 1.5 }, { name: 'b', v: -2 }], blob: Uint8Array.from({ length: 100 }, (_, i) => i), big: 9007199254740993n, ok: true }

const plain = (v) => JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? `${x}n` : ArrayBuffer.isView(x) ? Array.from(x, (y) => (typeof y === 'bigint' ? `${y}n` : y)) : x)))
const same = (a, b) => JSON.stringify(plain(a)) === JSON.stringify(plain(b))
const roundTrip = (schema, msg) => T.makeDecoder(chan(1, '/t', 't', schema))(T.encode(schema, msg))

check(same(roundTrip(JOINT, jointMsg), jointMsg), 'a JointState with 29 joints decodes back equal')
check(same(roundTrip(IMU, imuMsg), imuMsg), 'an Imu decodes back equal')
check(same(roundTrip(ODOM, odomMsg), odomMsg), 'an Odometry (nested, with two 36-number covariances) decodes back equal')
check(same(roundTrip(CUSTOM, customMsg), customMsg), 'a custom nested message with a 64-bit integer decodes back equal, the integer exactly')

// --- folding and the plottable numbers -----------------------------------------------------------------------------------
const odom = roundTrip(ODOM, odomMsg)
const folded = T.summarise(odom)
check(folded.pose.covariance.kind === 'folded' && folded.pose.covariance.count === 36 && folded.pose.covariance.min === 0 && folded.pose.covariance.max === 35 && folded.pose.covariance.first.length === 8,
  'a list over 32 items folds to its count, range and first 8')
check(T.summarise(roundTrip(JOINT, jointMsg)).position.length === 29, 'a list of 29 is shown whole')
check(roundTrip(CUSTOM, customMsg).blob.length === 100 && T.summarise(roundTrip(CUSTOM, customMsg)).blob.kind === 'folded', 'a byte array over 32 folds too')
check(ArrayBuffer.isView(odom.pose.covariance) && odom.pose.covariance.length === 36 && !('kind' in odom.pose.covariance) && folded.pose.covariance !== odom.pose.covariance, 'summarise leaves the decoded message itself unchanged (its covariance is still the 36-number list)')
const leaves = new Map(T.numericFields(roundTrip(JOINT, jointMsg)).map((l) => [l.path, l.value]))
check(leaves.has('position[3]') && Math.abs(leaves.get('position[3]') - 0.3) < 1e-9 && leaves.get('header.stamp.sec') === 1700000000, 'plottable fields include position[3] and header.stamp.sec')
check(!T.numericFields(odom).some((l) => l.path.startsWith('pose.covariance')), 'a folded list is not offered for plotting')
check(T.numericFields(roundTrip(IMU, imuMsg)).some((l) => l.path === 'orientation_covariance[8]'), 'a 9-number list is offered by index')
check(T.numericFields(roundTrip(CUSTOM, customMsg)).find((l) => l.path === 'big')?.value === 9007199254740992, 'a 64-bit integer plots as a number')
check(T.numericFields(roundTrip(JOINT, jointMsg), 10).length === 10, 'the number of plottable fields is capped')

// --- paths ------------------------------------------------------------------------------------------------------------------
const steps = T.parsePath('pose.pose.position.x')
check(JSON.stringify(steps) === '["pose","pose","position","x"]' && T.readNumber(odom, steps) === 1, 'a path reads its number')
check(T.readNumber(roundTrip(JOINT, jointMsg), T.parsePath('position[3]')) === 0.30000000000000004 || Math.abs(T.readNumber(roundTrip(JOINT, jointMsg), T.parsePath('position[3]')) - 0.3) < 1e-9, 'a path with an index reads its number')
for (const bad of ['', 'a..b', '[0]', 'a[', 'a[x]', '.a', 'a.', 'a b', 'a[1]b', 'x'.repeat(300)]) check(T.parsePath(bad) === null, `a bad path is refused: ${JSON.stringify(bad.slice(0, 12))}`)
check(T.readNumber(odom, T.parsePath('constructor')) === null && T.readNumber(odom, T.parsePath('__proto__')) === null, 'a path cannot reach the object\'s own prototype')
check(T.readNumber(Object.create({ secret: 5 }), ['secret']) === null && T.readNumber({ secret: 5 }, ['secret']) === 5, 'a path reads only what the message itself holds, not what it inherits')
check(T.readNumber(odom, T.parsePath('pose.nope')) === null && T.readNumber(roundTrip(JOINT, jointMsg), T.parsePath('position[99]')) === null, 'a path that leads nowhere reads null')
check(T.readNumber(odom, T.parsePath('child_frame_id')) === null, 'a path to text reads null')

// --- the command to copy, and values ---------------------------------------------------------------------------------------
check(T.echoCommand('/joint_states') === 'ros2 topic echo /joint_states', 'echo command for a plain topic')
check(T.echoCommand('/a; rm -rf ~') === "ros2 topic echo '/a; rm -rf ~'" && T.echoCommand("/it's") === "ros2 topic echo '/it'\\''s'", 'a topic with a space, a semicolon or a quote is quoted, so a pasted line runs only the echo')
check(T.formatValue(0.123456789) === '0.123457' && T.formatValue(9007199254740993n) === '9007199254740993' && T.formatValue('x'.repeat(300)).length < 210, 'values format short, 64-bit whole, text cut')

// --- the ring ---------------------------------------------------------------------------------------------------------------
{
  const ring = new T.FieldRing()
  for (let i = 0; i < 100000; i++) ring.push(i * 0.01, i)
  check(ring.length === T.RING_CAPACITY && ring.capacity === T.RING_CAPACITY, 'a ring keeps its size after 100 000 pushes')
  const w = ring.window(0, Infinity)
  check(w.t.length === T.RING_CAPACITY && w.v[w.v.length - 1] === 99999 && w.t.every((t, i) => i === 0 || t > w.t[i - 1]), 'a ring gives its newest points, oldest first')
  const mid = ring.window(w.t[10], w.t[19])
  check(mid.t.length === 10, 'a window picks the points between two times')
  const fast = new T.FieldRing()
  for (let i = 0; i < 1000; i++) fast.push(i / 1000, i)
  check(fast.length >= 190 && fast.length <= 201 && fast.decimated === 1000 - fast.length, `a 1 kHz field keeps one point per 5 ms (${fast.length} of 1000)`)
  const back = new T.FieldRing()
  back.push(10, 1)
  back.push(11, 2)
  back.push(5, 3)
  check(back.length === 1 && back.window(0, 100).v[0] === 3, 'time going backwards (a seek) starts the ring again')
  check(!back.push(NaN, 1) && !back.push(20, Infinity) && back.length === 1, 'a value that is not a finite number is not stored')
  const rings = new T.FieldRings()
  for (let i = 0; i < T.MAX_FIELDS; i++) rings.get('f' + i)
  check(rings.get('f0') !== null && rings.get('one-too-many') === null && rings.keys().length === 64, 'at most 64 fields are plotted')
  rings.remove('f0')
  check(rings.get('one-too-many') !== null, 'removing a field frees its place')
}

// --- what the plot does with the points: rate of change, moving average, degrees, CSV ----------------------------------------
{
  const w = { t: Float64Array.from([0, 1, 2, 4, 5]), v: Float64Array.from([0, 2, 6, 6, 16]) }
  const d = T.derivative(w)
  check(d.t.join() === '1,2,4,5' && d.v.join() === '2,4,0,10', 'rate of change: change per second between points, worked out by hand (2, 4, 0 over 2 s, 10), first point dropped')
  const dup = T.derivative({ t: Float64Array.from([0, 1, 1, 2]), v: Float64Array.from([0, 1, 5, 3]) })
  check(dup.t.join() === '1,2' && dup.v.join() === '1,-2', 'rate of change skips a repeated time instead of dividing by zero')
  check(T.derivative({ t: Float64Array.from([3]), v: Float64Array.from([1]) }).t.length === 0 && T.derivative({ t: new Float64Array(0), v: new Float64Array(0) }).v.length === 0, 'rate of change of one point or none is empty')
  const a3 = T.movingAverage(w, 3)
  check(a3.v[0] === 0 && a3.v[1] === 1 && a3.v[2] === 8 / 3 && a3.v[3] === 14 / 3 && a3.v[4] === 28 / 3 && a3.t === w.t, 'moving average of 3: fewer points at the start, then the mean of the last three, by hand (0, 1, 8/3, 14/3, 28/3)')
  // a first value that is not 0, so a window that forgets to drop the oldest point shows
  const w1 = { t: Float64Array.from([0, 1, 2, 3, 4]), v: Float64Array.from([10, 2, 6, 6, 16]) }
  const b3 = T.movingAverage(w1, 3)
  check(b3.v[0] === 10 && b3.v[1] === 6 && b3.v[2] === 6 && b3.v[3] === 14 / 3 && b3.v[4] === 28 / 3, 'moving average of 3 with a first value of 10: the oldest point leaves the window (10, 6, 6, 14/3, 28/3)')
  const a5 = T.movingAverage(w)
  check(T.AVERAGE_POINTS === 5 && a5.v[3] === 3.5 && a5.v[4] === 6, 'the default average is of 5 points (3.5 at the fourth, 6 at the fifth)')
  const deg = T.applySeries({ t: Float64Array.from([0, 1]), v: Float64Array.from([Math.PI, Math.PI / 2]) }, { mode: 'raw', degrees: true })
  check(Math.abs(deg.v[0] - 180) < 1e-12 && Math.abs(deg.v[1] - 90) < 1e-12 && T.RAD_TO_DEG === 180 / Math.PI, 'degrees: the numbers are multiplied by 180/π (π is 180, π/2 is 90)')
  const raw = T.applySeries(w, { mode: 'raw', degrees: false })
  check(raw === w, 'raw and not degrees leaves the points as they are')
  const rateDeg = T.applySeries(w, { mode: 'rate', degrees: true })
  check(Math.abs(rateDeg.v[1] - 4 * T.RAD_TO_DEG) < 1e-9 && rateDeg.t.join() === '1,2,4,5', 'rate of change in degrees: the rate is worked out first, then multiplied by 180/π')
  check(T.seriesUnit({ mode: 'raw', degrees: false }) === '' && T.seriesUnit({ mode: 'raw', degrees: true }) === 'deg' && T.seriesUnit({ mode: 'rate', degrees: true }) === 'deg/s' && T.seriesUnit({ mode: 'rate', degrees: false }) === '/s', 'units are named for the mode and the switch')
  check(T.seriesTitle('/j', 'position[3]', { mode: 'rate', degrees: true }) === '/j position[3], rate of change, deg/s' && T.seriesTitle('/j', 'x', { mode: 'raw', degrees: false }) === '/j x', 'a title says the topic, the field, how it is drawn and the unit')
  const e = T.extent(Float64Array.from([3, -1, 7, 2]))
  check(e.min === -1 && e.max === 7 && e.last === 2 && T.extent(new Float64Array(0)) === null, 'extent: lowest, highest, latest; none when empty')

  for (const p of ['yaw', 'pose.roll', 'imu.pitch', 'angle', 'joint_yaw', 'position[3]', 'state.position[0]', 'Yaw']) check(T.isAngleField(p), `${p} is offered in degrees`)
  for (const p of ['pose.pose.position.x', 'position', 'velocity[2]', 'effort[0]', 'yawn', 'angular_velocity.z', 'x', 'orientation.w']) check(!T.isAngleField(p), `${p} is not taken for an angle`)

  const csv = T.seriesCsv(
    [{ name: '/a x', points: { t: Float64Array.from([10, 11, 12]), v: Float64Array.from([1, 2.5, 3]) } }, { name: '/b y, rate', points: { t: Float64Array.from([11, 12, 13]), v: Float64Array.from([-4, 5, 6]) } }],
    10
  )
  const lines = csv.trimEnd().split('\n')
  check(lines[0] === 't,t_rel_s,/a x,"/b y, rate"', 'CSV: a header with the time columns and one column per plotted series, quoted where the name holds a comma')
  check(lines.length === 5 && lines[1] === '10.000000,0.0000,1,' && lines[2] === '11.000000,1.0000,2.5,-4' && lines[4] === '13.000000,3.0000,,6', 'CSV: one row per time, an empty cell where a series has no point')
  check(csv.endsWith('\n') && !csv.includes('\r'), 'CSV: lines end with a line feed, and the file ends with one')
  check(T.csvText('=1+1') === "'=1+1" && T.csvText('@x') === "'@x" && T.csvText('-3') === "'-3" && T.csvText('a\nb') === 'a b' && T.csvText('say "hi"') === '"say ""hi"""', 'CSV text: a leading = + - @ is made harmless, line breaks go, quotes are doubled')
  check(T.seriesCsv([], 0) === 't,t_rel_s\n', 'CSV with no series is only the header')
}

// --- the ring: pause holds a window while the ring keeps filling -------------------------------------------------------------
{
  const ring = new T.FieldRing()
  check(ring.newest === -Infinity && ring.oldest === Infinity, 'an empty ring has no newest and no oldest')
  for (let i = 0; i < 100; i++) ring.push(i * 0.1, i)
  const frozenEnd = ring.newest
  const held = ring.window(frozenEnd - 5, frozenEnd)
  for (let i = 100; i < 150; i++) ring.push(i * 0.1, i)
  const again = ring.window(frozenEnd - 5, frozenEnd)
  check(held.t.length === 51 && again.t.length === 51 && again.v.join() === held.v.join(), 'a window ending at a fixed time gives the same points while the ring keeps filling')
  check(ring.length === 150 && Math.abs(ring.newest - 14.9) < 1e-9 && ring.oldest === 0, 'and the ring grew (150 points held), with the right oldest and newest')
}

// --- field search ---------------------------------------------------------------------------------------------------------
{
  const index = T.buildFieldIndex([chan(1, '/joint_states', 'sensor_msgs/msg/JointState', JOINT), chan(2, '/imu', 'sensor_msgs/msg/Imu', IMU), chan(3, '/odom', 'nav_msgs/msg/Odometry', ODOM),
    chan(4, '/odd', 'x/Y', 'foo', { encoding: 'json', schemaEncoding: 'jsonschema' })])
  const pos = T.searchFields(index, 'position')
  check(pos.some((e) => e.topic === '/joint_states' && e.path === 'position[]' && e.dynamic) && pos.some((e) => e.topic === '/odom' && e.path === 'pose.pose.position.x' && !e.dynamic), 'searching "position" finds it on two topics')
  check(T.searchFields(index, 'POSITION').length === pos.length, 'search ignores case')
  check(T.searchFields(index, 'joint position')[0]?.path === 'position[]', 'every word must match, in the topic or the path')
  check(T.searchFields(index, 'orientation covariance').some((e) => e.path === 'orientation_covariance[8]'), 'a fixed list is spelled out by index')
  check(T.searchFields(index, 'xyzzy').length === 0 && T.searchFields(index, '  ').length === 0, 'no match and an empty query give nothing')
  check(!index.some((e) => e.topic === '/odd'), 'a topic whose schema cannot be read adds nothing and does not stop the search')
  check(T.buildFieldIndex([chan(1, '/imu', 'x', IMU)].concat(Array.from({ length: 400 }, (_, i) => chan(i + 2, '/c' + i, 'x', JOINT)))).length <= 50000, 'the index is capped')
  check(T.channelFields(chan(1, '/imu', 'x', IMU), 5).length === 5, 'one topic adds at most its share')
}

// --- limits: each of these must end in a typed error, quickly, without a large allocation ------------------------------------
const expect = (what, code, fn) => {
  const heap = process.memoryUsage().heapUsed
  const t0 = performance.now()
  let got = null
  try {
    fn()
  } catch (e) {
    got = e
  }
  const ms = performance.now() - t0
  const grew = (process.memoryUsage().heapUsed - heap) / 1048576
  check(got instanceof T.DecodeError && got.code === code, `${what}: DecodeError '${code}' (got ${got instanceof T.DecodeError ? got.code : got?.constructor?.name ?? 'no error'})`)
  check(ms < 1000 && grew < 64, `${what}: ended in ${ms.toFixed(0)} ms, heap grew ${grew.toFixed(1)} MB`)
}
{
  const withLength = (schema, msg, n) => {
    const bytes = T.encode(schema, msg)
    new DataView(bytes.buffer, bytes.byteOffset).setUint32(4, n, true) // the first field's length, just after the 4-byte header
    return bytes
  }
  const floats = 'float64[] data\n'
  const strs = 'string[] data\n'
  const bools = 'bool[] data\n'
  const inner = 'my_pkg/Inner[] data\n' + SEP + 'MSG: my_pkg/Inner\nuint8 a\n'
  for (const n of [2 ** 31, 0xffffffff, 1_000_001]) {
    expect(`a float64 list that claims ${n} items`, 'truncated', () => T.makeDecoder(chan(1, '/t', 't', floats))(withLength(floats, { data: [1, 2] }, n)))
    expect(`a string list that claims ${n} items`, 'truncated', () => T.makeDecoder(chan(1, '/t', 't', strs))(withLength(strs, { data: ['a', 'b'] }, n)))
    expect(`a bool list that claims ${n} items`, 'truncated', () => T.makeDecoder(chan(1, '/t', 't', bools))(withLength(bools, { data: [true, false] }, n)))
    expect(`a list of messages that claims ${n} items`, 'truncated', () => T.makeDecoder(chan(1, '/t', 't', inner))(withLength(inner, { data: [{ a: 1 }, { a: 2 }] }, n)))
  }
  const whole = T.encode(JOINT, jointMsg)
  expect('a record cut to half', 'truncated', () => T.makeDecoder(chan(1, '/t', 't', JOINT))(whole.subarray(0, whole.length >> 1)))
  // a record that is complete but cannot be read is 'invalid', not 'truncated' (a wide string is a type the library refuses to read)
  expect('a record of a type the library cannot read (wstring)', 'invalid', () => T.makeDecoder(chan(1, '/t', 't', 'wstring w\n'))(Uint8Array.of(0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0)))
  expect('a record of 3 bytes', 'truncated', () => T.makeDecoder(chan(1, '/t', 't', JOINT))(new Uint8Array(3)))
  expect('a record over 16 MB', 'too-large', () => T.makeDecoder(chan(1, '/t', 't', floats))(new Uint8Array(16 * 1024 * 1024 + 1)))
  check((() => { try { return T.makeDecoder(chan(1, '/t', 't', floats))(T.encode(floats, { data: new Float64Array(1000) })).data.length === 1000 } catch { return false } })(), 'a record just inside the limits still decodes, all 1000 numbers')
  // nesting: depth 32 is fine, 33 is refused, a type that contains itself is refused
  const chain = (n) => Array.from({ length: n }, (_, i) => `${i === 0 ? '' : `${SEP}MSG: p/L${i}\n`}${i === n - 1 ? 'uint8 leaf\n' : `p/L${i + 1} next\n`}`).join('')
  check(typeof T.makeDecoder(chan(1, '/t', 't', chain(32))) === 'function', 'a message type 32 levels deep is accepted')
  expect('a message type 33 levels deep', 'depth', () => T.makeDecoder(chan(1, '/t', 't', chain(33))))
  expect('a message type that contains itself', 'depth', () => T.makeDecoder(chan(1, '/t', 't', `p/A a\n${SEP}MSG: p/A\np/A a\nuint8 x\n`)))
  // a type that uses the next one twice, 32 times over: one visit per type, not 2^32 (each of these would hang without the memo)
  const fan = (n, leaf) => Array.from({ length: n }, (_, i) => `${i === 0 ? '' : `${SEP}MSG: p/L${i}\n`}${i === n - 1 ? leaf + '\n' : `p/L${i + 1} a\np/L${i + 1} b\n`}`).join('')
  {
    const t0 = performance.now()
    const accepted = typeof T.makeDecoder(chan(1, '/t', 't', fan(32, 'uint8 leaf'))) === 'function'
    check(accepted && performance.now() - t0 < 1000, `a 32-level schema whose types each use the next twice is accepted quickly (${(performance.now() - t0).toFixed(0)} ms)`)
  }
  expect('a 33-level schema whose types each use the next twice', 'depth', () => T.makeDecoder(chan(1, '/t', 't', fan(33, 'uint8 leaf'))))
  {
    const t0 = performance.now()
    const none = T.channelFields(chan(1, '/t', 't', fan(32, 'string leaf')))
    check(none.length === 0 && performance.now() - t0 < 1000, `listing the fields of that schema with only text leaves stops at its visit budget (${(performance.now() - t0).toFixed(0)} ms)`)
    const t1 = performance.now()
    const some = T.channelFields(chan(1, '/t', 't', fan(32, 'float64 leaf')))
    check(some.length > 0 && some.length <= 2000 && performance.now() - t1 < 1000, `and with number leaves it is capped and quick (${some.length} entries, ${(performance.now() - t1).toFixed(0)} ms)`)
  }
  expect('a type the schema does not define', 'schema', () => T.makeDecoder(chan(1, '/t', 't', 'p/Missing m\n')))
  expect('a schema that is not a message definition', 'schema', () => T.makeDecoder(chan(1, '/t', 't', 'this is { not } a message')))
  expect('a schema over 256 kB', 'too-large', () => T.makeDecoder(chan(1, '/t', 't', '# ' + 'x'.repeat(256 * 1024) + '\nuint8 a\n')))
  for (const [encoding, schemaEncoding] of [['json', 'jsonschema'], ['protobuf', 'protobuf'], ['cdr', 'omgidl'], ['cdr', 'ros2idl'], ['', ''], ['cdr', 'ros1msg']])
    expect(`a channel with ${encoding || 'no encoding'} and ${schemaEncoding || 'no schema'}`, 'encoding', () => T.makeDecoder(chan(1, '/t', 't', floats, { encoding, schemaEncoding })))
  // a field called __proto__ must not become the prototype of the decoded object, nor of its folded copy. A complex field is used because
  // assigning a number to __proto__ is ignored by the language, which would make the check pass whatever the code does.
  let proto = null
  const protoSchema = 'p/X __proto__\nuint8 a\n' + SEP + 'MSG: p/X\nfloat64 polluted\n'
  try {
    proto = T.makeDecoder(chan(1, '/t', 't', protoSchema))(T.encode(protoSchema, JSON.parse('{"__proto__":{"polluted":7},"a":1}')))
  } catch (e) {
    proto = e
  }
  check(proto instanceof T.DecodeError || (Object.getPrototypeOf(proto) === Object.prototype && !('polluted' in proto) && T.summarise(proto).polluted === undefined),
    'a field named __proto__ cannot change the decoded object\'s prototype (or the library refuses the name)')
  // summarise alone, on an object that really has an own __proto__ key (JSON.parse makes one)
  const hostile = JSON.parse('{"__proto__":{"polluted":7},"a":1}')
  const copy = T.summarise(hostile)
  check(Object.getPrototypeOf(copy) === Object.prototype && copy.polluted === undefined && copy.a === 1 && Object.keys(copy).length === 2, 'summarise copies a __proto__ key as data and does not re-parent its copy')
}

// --- MCAP recordings --------------------------------------------------------------------------------------------------------
{
  const { zstdCompressSync } = await import('node:zlib')
  const zstd = (d) => new Uint8Array(zstdCompressSync(d))
  const T0 = 1_700_000_000_000_000_000n
  const STEP = 10_000_000n
  const N = 500
  const fixtures = {
    'plain, indexed': await T.makeMcap({}),
    'zstd, indexed': await T.makeMcap({ compression: 'zstd', zstd }),
    'lz4, indexed': await T.makeMcap({ compression: 'lz4' }),
    'plain, no statistics': await T.makeMcap({ statistics: false }),
    'plain, no summary': await T.makeMcap({ summary: false }),
    'zstd, no summary': await T.makeMcap({ compression: 'zstd', zstd, summary: false }),
    'lz4, no summary': await T.makeMcap({ compression: 'lz4', summary: false }),
    'no chunks, no summary': await T.makeMcap({ chunks: false, summary: false }),
  }
  const decodeX = T.makeDecoder(chan(1, '/a', 'check/X', T.FIXTURE_SCHEMA))
  const open = (bytes, opts) => T.openMcap(T.bytesReadable(bytes), opts)
  const collect = async (file, from, max = Infinity) => {
    const out = []
    for await (const m of file.messages(from)) {
      out.push(m)
      if (out.length >= max) break
    }
    return out
  }
  const fails = async (what, code, fn) => {
    try {
      await fn()
      check(false, `${what}: should have been refused`)
    } catch (e) {
      check(e instanceof T.McapError && e.code === code && e.message.length > 30 && !/\[object|\[library|\n\s+at /.test(e.message), `${what}: refused as '${code}' in plain words (got ${e?.code ?? e?.name}: ${e?.message})`)
    }
  }

  for (const [name, bytes] of Object.entries(fixtures)) {
    const f = await open(bytes)
    const indexed = name.endsWith('indexed')
    check(f.indexed === indexed, `${name}: ${indexed ? 'uses the file\'s own summary' : 'is scanned once'}`)
    check(f.channels.length === 3 && f.channels.map((c) => c.topic).sort().join() === '/a,/b,/c', `${name}: three topics found`)
    check(f.channels.every((c) => c.type === 'check/X' && c.schemaEncoding === 'ros2msg' && c.encoding === 'cdr' && c.schema === T.FIXTURE_SCHEMA), `${name}: type, schema text and encodings carried across`)
    check(f.messageCount === BigInt(N) && f.startNs === T0 && f.endNs === T0 + BigInt(N - 1) * STEP, `${name}: message count and time range`)
    check(f.channels.every((c) => c.rateHz !== undefined && Math.abs(c.rateHz - 100 / 3) < 1), `${name}: each topic's rate is about 33 Hz`)
    check(f.warning === undefined, `${name}: no warning on a complete file`)
    const all = await collect(f)
    check(all.length === N && all.every((m, i) => m.logNs === T0 + BigInt(i) * STEP && decodeX(m.data).x === i), `${name}: all 500 messages come back in time order, each decoding to its own number`)
    // seeking: the first message at or after a time, for times on and between messages, before the start and past the end
    for (const i of [0, 1, 99, 100, 255, 256, 257, 400, 498, 499]) {
      const on = await collect(f, T0 + BigInt(i) * STEP, 1)
      check(on.length === 1 && decodeX(on[0].data).x === i, `${name}: seek to message ${i}`)
      if (i < N - 1) {
        const between = await collect(f, T0 + BigInt(i) * STEP + 1n, 1)
        check(between.length === 1 && decodeX(between[0].data).x === i + 1, `${name}: seek just after message ${i} lands on message ${i + 1}`)
      }
    }
    check((await collect(f, T0 - 5n * STEP, 1)).at(0)?.logNs === T0, `${name}: seek before the start gives the first message`)
    check((await collect(f, T0 + BigInt(N) * STEP)).length === 0, `${name}: seek past the end gives nothing`)
    const tail = await collect(f, T0 + 250n * STEP)
    check(tail.length === 250 && decodeX(tail[0].data).x === 250 && decodeX(tail.at(-1).data).x === 499, `${name}: a seek keeps going to the end of the file`)
  }

  // one more pass over the scanned files: the same answers when the time index is cut to a single entry (seeks then read forward)
  for (const name of ['plain, no summary', 'zstd, no summary', 'no chunks, no summary']) {
    const f = await open(fixtures[name], { limits: { timeIndex: 1 } })
    const m = await collect(f, T0 + 400n * STEP, 1)
    check(m.length === 1 && decodeX(m[0].data).x === 400, `${name}: seek still exact when the time index is capped at one entry`)
  }

  // a seek on a scanned file starts reading at the nearest chunk or group, not at the top of the file
  for (const name of ['plain, no summary', 'zstd, no summary', 'lz4, no summary', 'no chunks, no summary']) {
    const bytes = fixtures[name]
    const reads = []
    const spy = { size: bytes.length, read: async (offset, length) => (reads.push(offset), bytes.slice(offset, offset + length)) }
    const f = await T.openMcap(spy)
    reads.length = 0
    await collect(f, T0 + 450n * STEP, 1)
    check(reads[0] > 0 && reads[0] < bytes.length, `${name}: a seek near the end starts reading part-way into the file (offset ${reads[0]} of ${bytes.length})`)
    reads.length = 0
    await collect(f, undefined, 1)
    check(reads[0] === 0, `${name}: reading from the start begins at the top of the file`)
  }

  // the scan gives the event loop its turns, and reports progress
  {
    const y = T.makeYielder(0, () => performance.now(), async () => {})
    let last = 0
    const f = await open(fixtures['zstd, no summary'], { yielder: y, onProgress: (p) => (last = p) })
    check(y.yields > 0 && last === 1 && f.messageCount === BigInt(N), 'a scan yields to the event loop and reports progress up to 1')
    const lazy = T.makeYielder(1e9)
    await open(fixtures['zstd, no summary'], { yielder: lazy })
    check(lazy.yields === 0, 'the yielder stays out of the way within its budget (negative case: a huge budget never yields)')
  }

  // --- refusals: each ends in a plain-language McapError and leaves the caller running --------------------------------------
  const flip = (bytes, at, value) => {
    const c = bytes.slice()
    c[at] = value
    return c
  }
  const topLevel = (bytes) => {
    const out = []
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    for (let p = 8; p + 9 <= bytes.length; ) {
      const len = Number(dv.getBigUint64(p + 1, true))
      out.push({ opcode: bytes[p], at: p, len })
      if (bytes[p] === 0x02) break
      p += 9 + len
    }
    return out
  }
  await fails('a file that is not MCAP', 'magic', () => open(new TextEncoder().encode('this is not an mcap file at all')))
  await fails('an empty file', 'magic', () => open(new Uint8Array(0)))
  await fails('a damaged signature', 'magic', () => open(flip(fixtures['plain, indexed'], 2, 0)))
  await fails('a file over the size cap', 'size', () => open(fixtures['plain, indexed'], { limits: { file: 1000 } }))
  for (const name of ['plain, indexed', 'plain, no summary']) {
    await fails(`${name}, more topics than the cap`, 'channels', () => open(fixtures[name], { limits: { channels: 2 } }))
    await fails(`${name}, a message over the record cap`, 'record-too-large', async () => {
      const f = await open(fixtures[name], { limits: { record: 4 } })
      await collect(f)
    })
  }
  await fails('more chunks than the cap', 'chunks', () => open(fixtures['plain, indexed'], { limits: { chunkIndexes: 1 } }))
  // a chunk index that claims a huge message index must be refused before anything is read for it
  {
    const bytes = fixtures['plain, indexed'].slice()
    const dv = new DataView(bytes.buffer)
    const ci = topLevel(bytes).find((r) => r.opcode === 0x08)
    const mapLen = dv.getUint32(ci.at + 9 + 32, true)
    dv.setBigUint64(ci.at + 9 + 32 + 4 + mapLen, 1n << 40n, true)
    dv.setUint32(bytes.length - 12, 0, true) // the footer's summary CRC: 0 means 'not computed', so a patched summary is still believed
    await fails('a chunk index claiming a message index bigger than the file', 'chunks', () => open(bytes))
  }
  {
    // a file with chunk indexes but no Statistics record is scanned, so the count is the real one rather than 0
    const f = await open(fixtures['plain, no statistics'])
    check(!f.indexed && f.messageCount === BigInt(N) && f.channels.length === 3, 'plain, no statistics: scanned, with the real message count and three topics')
    check((await collect(f)).length === N, 'plain, no statistics: all 500 messages come back')
  }
  for (const name of ['zstd, indexed', 'lz4, indexed', 'zstd, no summary', 'lz4, no summary']) {
    await fails(`${name}, chunks over the unpacked-size cap`, 'chunk-too-large', async () => {
      const f = await open(fixtures[name], { limits: { chunk: 100 } })
      await collect(f)
    })
  }
  for (const name of ['zstd, indexed', 'zstd, no summary']) {
    // a chunk that declares a huge unpacked size must be refused before anything is allocated for it
    const chunk = topLevel(fixtures[name]).find((r) => r.opcode === 0x06)
    const big = fixtures[name].slice()
    new DataView(big.buffer).setBigUint64(chunk.at + 9 + 16, 1n << 40n, true)
    const before = process.memoryUsage().arrayBuffers
    await fails(`${name}, a chunk declaring 1 TB unpacked`, 'chunk-too-large', async () => {
      const f = await open(big)
      await collect(f)
    })
    check(process.memoryUsage().arrayBuffers - before < 128 * 1024 * 1024, `${name}: the refused chunk allocated nothing large`)
    // a chunk that declares a smaller size than it holds: the chunk's own checksum catches it
    const small = fixtures[name].slice()
    new DataView(small.buffer).setBigUint64(chunk.at + 9 + 16, 10n, true)
    await fails(`${name}, a chunk declaring 10 bytes but holding more`, 'corrupt', async () => {
      const f = await open(small)
      await collect(f)
    })
  }
  {
    // a compression ROCO does not read (the name is the same length, so the offsets stay valid)
    const bytes = fixtures['zstd, indexed'].slice()
    const dv = new DataView(bytes.buffer)
    const text = new TextDecoder('latin1').decode(bytes)
    for (let at = text.indexOf('zstd'); at >= 0; at = text.indexOf('zstd', at + 1)) {
      const before = dv.getUint32(at - 4, true)
      if (before === 4) bytes.set(new TextEncoder().encode('zstx'), at)
    }
    await fails('a chunk compressed with an unknown method', 'compression', async () => {
      const f = await open(bytes)
      await collect(f)
    })
  }
  {
    // a file cut off in the middle: what was read stays usable, with a warning
    const cut = fixtures['zstd, indexed'].slice(0, Math.floor(fixtures['zstd, indexed'].length * 0.6))
    const f = await open(cut)
    const got = await collect(f)
    check(!f.indexed && typeof f.warning === 'string' && f.warning.length > 30 && got.length > 0 && got.length < N && f.channels.length === 3, 'a recording cut short opens with what it holds and a warning')
    check(got.every((m, i) => m.logNs === T0 + BigInt(i) * STEP), 'the cut-short recording still returns its messages in order')
    await fails('a recording cut off before its first message', 'truncated', () => open(fixtures['plain, indexed'].slice(0, 20)))
  }
  {
    // a lying chunk length in a scanned file must not make the reader wait for gigabytes: it stops once the cap of buffered bytes is passed
    const chunk = topLevel(fixtures['plain, no summary']).find((r) => r.opcode === 0x06)
    const lie = fixtures['plain, no summary'].slice()
    new DataView(lie.buffer).setBigUint64(chunk.at + 1, 1n << 40n, true)
    const t = performance.now()
    await fails('a record length of 1 TB in a scanned file', 'record-too-large', () => open(lie, { limits: { buffered: 1000 } }))
    check(performance.now() - t < 5000, 'the 1 TB length is refused in under 5 s')
    // an indexed file whose chunk reaches past the end of the file
    const ic = topLevel(fixtures['plain, indexed']).find((r) => r.opcode === 0x06)
    const past = fixtures['plain, indexed'].slice()
    new DataView(past.buffer).setBigUint64(ic.at + 1, BigInt(past.length) + 1000n, true)
    await fails('an indexed chunk reaching past the end of the file', 'corrupt', async () => {
      const f = await open(past)
      await collect(f)
    })
  }
  {
    // a damaged byte inside a chunk's messages: only the chunk checksum notices (the message still parses)
    for (const name of ['plain, indexed', 'plain, no summary']) {
      const chunk = topLevel(fixtures[name]).find((r) => r.opcode === 0x06)
      const at = chunk.at + 9 + chunk.len - 1
      const bad = flip(fixtures[name], at, fixtures[name][at] ^ 0x55)
      await fails(`${name}, one damaged byte in a chunk`, 'corrupt', async () => {
        const f = await open(bad)
        await collect(f)
      })
    }
  }
}

// --- the recording worker, in Chrome, under the page's script policy ---------------------------------------------------------------
// The worker is bundled like the build does, served as a file with the header `script-src 'self' 'wasm-unsafe-eval'` (a worker takes
// its policy from its own response, so eval inside it would be blocked), and given recordings to open, read and seek. The answers
// must equal what Node gave above. A second worker that calls eval proves the policy is really enforced.
{
  const { createServer } = await import('node:http')
  const { zstdCompressSync } = await import('node:zlib')
  const { launchChrome } = await import('./lib-browser.mjs')
  const wb = await rolldown({ input: fileURLToPath(new URL('src/workers/topicWorker.ts', root)), logLevel: 'silent' })
  const workerCode = (await wb.generate({ format: 'esm' })).output[0].code
  await wb.close()
  check(!usesEvalText(workerCode), 'the bundled recording worker (with the MCAP, zstd and lz4 libraries) uses no eval and no new Function')
  // every package the worker bundles has a licence notice: Vite lists only the page's, so add-licenses adds the worker's by name
  {
    const { WORKER_PACKAGES, licenceFileOf } = await import('./add-licenses.mjs')
    const bundled = new Set()
    const wb2 = await rolldown({ input: fileURLToPath(new URL('src/workers/topicWorker.ts', root)), logLevel: 'silent' })
    for (const id of Object.keys((await wb2.generate({ format: 'esm' })).output[0].modules)) {
      const m = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(id.replaceAll('\\', '/'))
      if (m) bundled.add(m[1])
    }
    await wb2.close()
    const unlisted = (names, listed) => [...names].filter((n) => !listed.includes(n) && n !== 'lz4js')
    check(bundled.size > 0 && unlisted(bundled, WORKER_PACKAGES).length === 0, `every package in the recording worker has a licence notice (found ${[...bundled].join(', ')}; unlisted: ${unlisted(bundled, WORKER_PACKAGES).join(', ') || 'none'})`)
    check(unlisted(new Set([...bundled, 'some-new-library']), WORKER_PACKAGES).join() === 'some-new-library', 'the notice check can fail: a package missing from the list is reported')
    check(WORKER_PACKAGES.every((n) => licenceFileOf(`${fileURLToPath(root)}node_modules/${n}`) !== null), 'each listed package carries a licence file to copy')
    check(licenceFileOf(fileURLToPath(root)) !== null && licenceFileOf(`${fileURLToPath(root)}node_modules/lz4js`) === null, 'the licence file finder finds a file where there is one and none where there is none (lz4js)')
  }
  const T0 = 1_700_000_000_000_000_000n
  const STEP = 10_000_000n
  const zstd = (d) => new Uint8Array(zstdCompressSync(d))
  const files = {
    '/z.mcap': await T.makeMcap({ compression: 'zstd', zstd }),
    '/l.mcap': await T.makeMcap({ compression: 'lz4', summary: false }),
    '/p.mcap': await T.makeMcap({ chunks: false, summary: false }),
    '/bad.mcap': new TextEncoder().encode('not an mcap file, just some text that is long enough'),
  }
  const pageJs = `
const out = {}
window.__violations = []
document.addEventListener('securitypolicyviolation', (e) => window.__violations.push(e.violatedDirective))
const run = async () => {
  for (const name of ${JSON.stringify(Object.keys(files))}) {
    const blob = await (await fetch(name)).blob()
    const w = new Worker('/worker.js', { type: 'module' })
    const ask = (m) => new Promise((resolve, reject) => {
      w.onerror = (e) => reject(new Error('worker error: ' + e.message))
      const got = []
      w.onmessage = (e) => { if (e.data.type === 'progress') got.push(e.data.fraction); else resolve({ ...e.data, progress: got }) }
      w.postMessage(m)
    })
    const r = { opened: await ask({ type: 'open', file: new File([blob], name.slice(1)) }) }
    if (r.opened.type === 'opened') {
      let count = 0, first = null, last = null, x250 = null
      let from = 0n
      for (let b = await ask({ type: 'read', id: 1, fromNs: 0n, maxMessages: 64, maxBytes: 1 << 20 }); ; b = await ask({ type: 'read', id: 2, maxMessages: 64, maxBytes: 1 << 20 })) {
        for (const m of b.messages) { if (first === null) first = m.logNs; last = m.logNs; if (count === 250) x250 = Array.from(m.data); count++ }
        if (b.end) break
      }
      const s = await ask({ type: 'read', id: 3, fromNs: ${T0}n + 400n * ${STEP}n, maxMessages: 1, maxBytes: 1 << 20 })
      r.read = { count, first, last, x250, seek: s.messages[0]?.logNs ?? null, seekBytes: s.messages[0] ? Array.from(s.messages[0].data) : null }
    }
    w.terminate()
    out[name] = r
  }
  const ev = new Worker('/evil.js')
  out.evil = await new Promise((resolve) => { ev.onmessage = (e) => resolve(e.data) })
  window.__out = out
}
run().catch((e) => { window.__out = { error: String(e) } })
`
  const evilJs = `let r; try { r = 'eval ran: ' + eval('1+1') } catch (e) { r = 'blocked' } postMessage(r)`
  const server = createServer((req, res) => {
    const url = (req.url ?? '/').split('?')[0]
    const head = { 'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'" }
    if (url === '/') res.writeHead(200, { ...head, 'Content-Type': 'text/html' }).end('<!doctype html><title>t</title><script type="module" src="/page.js"></script>')
    else if (url === '/page.js') res.writeHead(200, { ...head, 'Content-Type': 'text/javascript' }).end(pageJs)
    else if (url === '/worker.js') res.writeHead(200, { ...head, 'Content-Type': 'text/javascript' }).end(workerCode)
    else if (url === '/evil.js') res.writeHead(200, { ...head, 'Content-Type': 'text/javascript' }).end(evilJs)
    else if (files[url]) res.writeHead(200, { ...head, 'Content-Type': 'application/octet-stream' }).end(Buffer.from(files[url]))
    else res.writeHead(404).end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const browser = await launchChrome('check-topics')
  try {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(String(e)))
    await page.goto(`http://127.0.0.1:${server.address().port}/`)
    await page.waitForFunction(() => window.__out, null, { timeout: 60000 })
    const out = await page.evaluate(() => window.__out)
    const violations = await page.evaluate(() => window.__violations)
    check(!out.error, `the worker page ran to the end (${out.error ?? 'ok'})`)
    check(errors.length === 0, `no page errors (${errors.join('; ')})`)
    check(out.evil === 'blocked', `the policy blocks eval inside a worker (the control worker said: ${out.evil})`)
    const data250 = Array.from(T.encode(T.FIXTURE_SCHEMA, { x: 250 }))
    const data400 = Array.from(T.encode(T.FIXTURE_SCHEMA, { x: 400 }))
    for (const name of ['/z.mcap', '/l.mcap', '/p.mcap']) {
      const r = out[name]
      const o = r?.opened
      check(o?.type === 'opened' && o.channels.length === 3 && o.messageCount === 500n && o.startNs === T0 && o.endNs === T0 + 499n * STEP, `${name}: the worker opens it and reports 3 topics, 500 messages and the time range`)
      check(o?.indexed === (name === '/z.mcap'), `${name}: indexed only when the file has a summary`)
      check(name === '/z.mcap' || (o?.progress?.length > 0 && o.progress.at(-1) === 1), `${name}: a scanned file reports progress up to 1`)
      check(r?.read?.count === 500 && r.read.first === T0 && r.read.last === T0 + 499n * STEP, `${name}: batches of 64 add up to all 500 messages, first to last`)
      check(JSON.stringify(r?.read?.x250) === JSON.stringify(data250), `${name}: a message's bytes arrive intact`)
      check(r?.read?.seek === T0 + 400n * STEP && JSON.stringify(r.read.seekBytes) === JSON.stringify(data400), `${name}: a seek restarts the read at the right message`)
    }
    const bad = out['/bad.mcap']?.opened
    check(bad?.type === 'failed' && bad.code === 'magic' && bad.message.length > 30, 'a file that is not MCAP gives a plain failure message from the worker, not a crash')
    check(violations.length === 0, `no policy violations on the page (${violations.join(', ')})`)
  } finally {
    await browser.close()
    server.close()
  }
}

// --- no eval in the decoder or its libraries (the page's CSP forbids it, and a worker's own eval is not covered by it) ----------
function usesEvalText(text) {
  return /\beval\s*\(|new\s+Function\b|\bFunction\s*\(/.test(text)
}
const usesEval = usesEvalText
check(usesEval("const f = new Function('return 1')") && usesEval('eval("1")'), 'the eval search can fail: it finds eval and new Function')
check(!usesEval(code), 'the decoder and the libraries it bundles use no eval and no new Function')

console.log(`check-topics: ${passed} passed${failed ? `, ${failed} FAILED` : ''}`)
process.exit(failed ? 1 : 0)
