// Checks the workbench's pure logic on real message bytes: ROS 2 messages are written with the CDR writer, then decoded, folded,
// searched and plotted back through src/topics. Every limit has a negative case (a lying length, a cut-short record, a type that
// nests too deep, an encoding ROCO does not read). Bundles the sources with rolldown in memory, like check-timeline.mjs.
//
//   node scripts/check-topics.mjs
import { readFileSync } from 'node:fs'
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

const b = await rolldown({ input: fileURLToPath(new URL('scripts/topics-harness.ts', root)), logLevel: 'silent', transform: { define: { 'import.meta.env.BASE_URL': '"/"' } } })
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

// --- messages of real ROS 2 programs, as the bridge sent them (scripts/check_ros2.py --save) ---------------------------------
// `values` is what ROS itself reads in the same bytes; the rest is what tools/ros2-test-pub/pub.py puts in
const reads = (m, bytes) => {
  try {
    return T.makeDecoder(chan(1, m.topic, m.type, m.schema))(bytes)
  } catch {
    return null
  }
}
for (const distro of ['humble', 'jazzy', 'lyrical']) {
  const { messages } = JSON.parse(readFileSync(new URL(`scripts/fixtures/ros2/${distro}.json`, root), 'utf8'))
  const got = {}
  for (const m of messages) {
    const bytes = Uint8Array.from(Buffer.from(m.cdr, 'base64'))
    got[m.topic] = reads(m, bytes)
    check(got[m.topic] !== null && same(got[m.topic], m.values), `${distro}: ${m.topic} (${m.type}) decodes to the values ROS itself reads`)
    // one byte too many after the 4 of the encapsulation
    const shifted = Uint8Array.from([...bytes.subarray(0, 4), 0, ...bytes.subarray(4)])
    check(!same(reads(m, shifted), m.values), `${distro}: ${m.topic} shifted by one byte does not decode to them`)
  }
  const { '/joint_states': joints, '/tf': tf, '/robot_description': robot, '/imu': imu } = got
  check(messages.length === 4 && joints?.name.join() === 'shoulder,wrist' && Number.isInteger(joints.position[0]) && Math.abs(joints.position[1] - joints.position[0] - 0.01) < 1e-9 &&
    joints.header.stamp.sec > 1.7e9 && ['base_link', 'lidar', 'odom'].includes(tf?.transforms[0].child_frame_id) && tf.transforms[0].transform.rotation.w === 1 &&
    robot?.data.startsWith('<robot name="roco_test">') && imu?.header.frame_id === 'imu' && imu.orientation.w === 1 && Number.isInteger(imu.angular_velocity.x),
    `${distro}: the four messages have the values the test robot sent`)
}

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
  check(back.length === 1 && back.window(0, 100).v[0] === 3, 'time going back by 6 s starts the ring again')
  check(!back.push(NaN, 1) && !back.push(20, Infinity) && back.length === 1, 'a value that is not a finite number is not stored')
  back.push(7, 4)
  back.push(6, 5) // from another sender, on its way for longer
  back.push(2.1, 6)
  back.push(8, 7)
  check([...back.window(0, 100).v].join() === '3,4,7' && back.decimated === 2, `points up to 5 s older are left out, and the others stay (${[...back.window(0, 100).v].join()})`)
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

  for (const p of ['yaw', 'pose.roll', 'imu.pitch', 'angle', 'joint_yaw', 'position[3]', 'state.position[0]', 'Yaw', 'joints.left_knee_joint.q']) check(T.isAngleField(p), `${p} is offered in degrees`)
  for (const p of ['pose.pose.position.x', 'position', 'velocity[2]', 'effort[0]', 'yawn', 'angular_velocity.z', 'x', 'orientation.w', 'joints.left_knee_joint.dq', 'q', 'motor.q']) check(!T.isAngleField(p), `${p} is not taken for an angle`)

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
    'plain, no message index': await T.makeMcap({ messageIndex: false }),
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
    check(reads[0] < 1000, `${name}: reading from the start begins at the first messages of the file (offset ${reads[0]})`)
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

  // --- reading a part: an end time, some channels, and newest first ---------------------------------------------------------
  const xOf = (m) => new DataView(m.data.buffer, m.data.byteOffset).getFloat64(4, true)
  const part = async (file, from, options) => {
    const out = []
    for await (const m of file.messages(from, options)) out.push(xOf(m))
    return out
  }
  const range = (a, b, keep = () => true) => Array.from({ length: b - a + 1 }, (_, i) => a + i).filter(keep)
  const eq = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])
  const at = (i) => T0 + BigInt(i) * STEP
  for (const [name, bytes] of Object.entries(fixtures)) {
    const reads = []
    const spy = { size: bytes.length, read: async (offset, length) => (reads.push({ offset, length }), bytes.slice(offset, offset + length)) }
    const f = await T.openMcap(spy)
    const id = (topic) => f.channels.find((c) => c.topic === topic).id
    check(eq(await part(f, at(100), { toNs: at(200) }), range(100, 200)), `${name}: a read from 100 to 200 gives both ends and nothing outside`)
    check(eq(await part(f, at(100), { toNs: at(200), back: true }), range(100, 200).reverse()), `${name}: the same read backwards gives the same messages, newest first`)
    check(eq(await part(f, undefined, { channelIds: [id('/b')] }), range(0, 499, (i) => i % 3 === 1)), `${name}: only the wanted channel is read`)
    check(eq(await part(f, at(301), { toNs: at(400), channelIds: [id('/a'), id('/c')], back: true }), range(301, 400, (i) => i % 3 !== 1).reverse()), `${name}: two channels, from the middle, backwards`)
    check((await part(f, at(10) + 1n, { toNs: at(11) - 1n })).length === 0 && (await part(f, at(20), { toNs: at(10) })).length === 0, `${name}: a range between two messages, and a range that ends before it starts, give nothing`)
    check((await part(f, undefined, { channelIds: [] })).length === 0, `${name}: no channel wanted, nothing read`)
    let seen = 0
    check((await part(f, undefined, { stop: () => ++seen > 5 })).length <= 5, `${name}: a read ends when it is told to stop`)
    reads.length = 0
    await part(f, at(0), { toNs: at(60) })
    const furthest = Math.max(...reads.map((r) => r.offset + r.length))
    check(reads.length > 0 && furthest < bytes.length * 0.6, `${name}: a read that ends early does not touch the rest of the file (up to ${furthest} of ${bytes.length})`)
  }
  for (const name of ['zstd, indexed', 'plain, indexed']) {
    // a topic that stops early: asking for its later messages unpacks no chunk
    const bytes = await T.makeMcap({ ...(name.startsWith('zstd') ? { compression: 'zstd', zstd } : {}), topicOf: (i) => (i < 60 ? 2 : i % 2) })
    const chunkAt = new Set(topLevel(bytes).filter((r) => r.opcode === 0x06).map((r) => r.at))
    const reads = []
    const f = await T.openMcap({ size: bytes.length, read: async (offset, length) => (reads.push(offset), bytes.slice(offset, offset + length)) })
    const c = f.channels.find((x) => x.topic === '/c').id
    reads.length = 0
    check((await part(f, at(200), { toNs: at(400), channelIds: [c] })).length === 0 && !reads.some((r) => chunkAt.has(r)), `${name}: a topic with no later message costs no chunk`)
    check(eq(await part(f, at(0), { channelIds: [c] }), range(0, 59)) && reads.some((r) => chunkAt.has(r)), `${name}: its earlier ones do (the count can see a chunk being read)`)
  }

  // --- messages that are not in time order in the file, and chunks that overlap in time --------------------------------------
  {
    const mixed = { at: (i) => i ^ 63, count: 512 }
    const ties = { at: (i) => i >> 3, count: 512 }
    for (const [name, o] of Object.entries({ indexed: {}, 'no summary': { summary: false }, 'no chunks': { summary: false, chunks: false } })) {
      const f = await open(await T.makeMcap({ ...mixed, ...o }))
      const forward = await part(f)
      check(eq(forward.map((x) => x ^ 63), range(0, 511)), `out of order, ${name}: the messages come in time order, none missing`)
      check(eq((await part(f, at(100), { toNs: at(300) })).map((x) => x ^ 63), range(100, 300)), `out of order, ${name}: a part of it too`)
      check(eq(await part(f, undefined, { back: true }), [...forward].reverse()), `out of order, ${name}: backwards is the exact reverse`)
      const t = await open(await T.makeMcap({ ...ties, ...o }))
      check(eq(await part(t, undefined, { back: true }), (await part(t)).reverse()) && eq(await part(t), range(0, 511)), `equal times, ${name}: file order forwards, its exact reverse backwards`)
      // limit 3000: one chunk (2000 bytes) fits, two that overlap do not
      if (name === 'no chunks') continue
      const low = { limits: { overlap: 3000 } }
      const refused = await open(await T.makeMcap({ ...mixed, ...o }), low)
      check(refused.channels.length === 3 && refused.messageCount === 512n, `overlapping chunks, ${name}: the file still opens and lists its topics`)
      await fails(`overlapping chunks, ${name}`, 'overlap', () => part(refused))
      check((await part(await open(await T.makeMcap(o), low))).length === N, `overlapping chunks, ${name}: chunks one after the other pass the same limit`)
    }
    // three topics written at the same moments, each message in a chunk of its own (about 1100 bytes): one topic alone stays under the limit
    const kB = new Uint8Array(1000)
    const f = await open(await T.makeMcap({ count: 600, chunkSize: 1, at: (i) => Math.floor(i / 3), pad: () => kB }), { limits: { overlap: 2500 } })
    await fails('chunks of three topics at once', 'overlap', () => part(f, undefined, { channelIds: f.channels.map((c) => c.id) }))
    check((await part(f, undefined, { channelIds: [f.channels[0].id] }).catch(() => [])).length === 200, 'chunks of three topics at once: one topic alone can still be read')
  }
  {
    // 40 messages of 100 kB in no chunk: read in pieces of about 1 MB, not all at once
    const big = new Uint8Array(100_000)
    const f = await open(await T.makeMcap({ chunks: false, summary: false, count: 40, pad: () => big }), { limits: { overlap: 3 * 1024 * 1024 } })
    check((await part(f).catch(() => [])).length === 40, 'large messages in no chunk: a recording in time order is not refused for overlapping')
  }
  {
    // sizes the file only claims: every chunk (or its index) says it unpacks to nothing
    const lie = (bytes) => {
      const c = bytes.slice()
      const dv = new DataView(c.buffer)
      let n = 0
      for (const r of topLevel(c)) {
        if (r.opcode === 0x08) {
          dv.setBigUint64(r.at + 9 + r.len - 8, 0n, true)
          n++
        }
        // the footer's checksum of the summary: 0 is "none"
        if (r.opcode === 0x02) dv.setUint32(r.at + 9 + 16, 0, true)
      }
      return [c, n]
    }
    const low = { limits: { overlap: 3000 } }
    const [over, n] = lie(await T.makeMcap({ compression: 'lz4', at: (i) => i % 50 }))
    const f = await open(over, low)
    check(f.indexed && n > 5, `an index that claims empty chunks: the file is read through it (${n} chunks)`)
    await fails('overlapping chunks whose index claims they are empty', 'overlap', () => part(f))
    const [row] = lie(await T.makeMcap({ compression: 'lz4' }))
    await fails('a chunk that is larger than its index says', 'corrupt', async () => part(await open(row)))
    const plain = await T.makeMcap({ summary: false, at: (i) => i % 50 })
    const dv = new DataView(plain.buffer)
    for (const r of topLevel(plain).filter((x) => x.opcode === 0x06)) {
      dv.setBigUint64(r.at + 9 + 16, 0n, true)
      dv.setUint32(r.at + 9 + 24, 0, true)
    }
    const scanned = await open(plain, low)
    check(scanned.messageCount === 500n, 'scanned chunks that claim to be empty: the messages in them are found')
    await fails('overlapping scanned chunks that claim to be empty', 'overlap', () => part(scanned))
  }
  for (const name of ['plain, no summary', 'no chunks, no summary']) {
    const f = await open(fixtures[name], { limits: { timeIndex: 1 } })
    check(eq(await part(f, at(400), { toNs: at(450), back: true }), range(400, 450).reverse()), `${name}: a part read backwards is right when the time index is capped at one entry`)
  }

  // --- chunks unpacked lately are kept, so short slices of one chunk do not unpack it again -----------------------------------
  {
    let n = 0
    const h = T.remembering({ ...T.MCAP_LIMITS, chunk: 100 }, { zstd: (b, size) => (n++, new Uint8Array(Number(size)).fill(b[0])) })
    const pack = (v) => new Uint8Array(10).fill(v)
    check(h.zstd(pack(1), 30n)[0] === 1 && h.zstd(pack(1), 30n)[0] === 1 && n === 1, 'the same chunk is unpacked once')
    check(h.zstd(pack(2), 30n)[0] === 2 && n === 2, 'another chunk of the same size is not taken for it')
    h.zstd(pack(1), 30n)
    check(n === 2, 'two chunks fit under the limit')
    h.zstd(pack(3), 30n)
    h.zstd(pack(1), 30n)
    check(n === 3, 'the one used last stays when a third comes')
    h.zstd(pack(2), 30n)
    check(n === 4, 'the one not used for longest is let go')
  }

  // --- a file without a summary can be read while it is being scanned ----------------------------------------------------------
  for (const [name, o] of Object.entries({ chunks: { compression: 'lz4', chunkSize: 100_000 }, 'no chunks': { chunks: false } })) {
    // bytes that do not compress, so the file is several slices long
    let seed = 1
    const pad = () => new Uint8Array(4000).map(() => (seed = (seed * 48271) % 2147483647) & 255)
    const bytes = await T.makeMcap({ ...o, summary: false, count: 1200, pad })
    const plainScan = await open(bytes)
    let during = null
    let unbounded = null
    let partial = null
    const seenAt = []
    const f = await open(bytes, {
      yielder: T.makeYielder(0),
      onProgress: (p) => seenAt.push(p),
      onPartial: (p, fraction) => {
        partial ??= { file: p, endNs: p.endNs, fraction, channels: p.channels.length, whole: p.messageCount }
        unbounded ??= part(p, at(50))
        during ??= part(p, at(50), { toNs: p.endNs }).then((xs) => ({ xs, progress: seenAt.at(-1) }))
      },
    })
    const got = await during
    const reached = Number((partial.endNs - T0) / STEP)
    check(partial.channels === 3 && partial.fraction < 1 && partial.whole < 1200n && !partial.file.indexed, `scan, ${name}: the part read so far is offered with its topics (at ${partial.fraction.toFixed(2)})`)
    check(got.progress < 1 && reached > 50 && eq(got.xs, range(50, reached)), `scan, ${name}: it is read from message 50 to ${reached} while the scan goes on (at ${got.progress})`)
    check(eq(await unbounded, range(50, reached)), `scan, ${name}: a read with no end time stops where the scan had come, so it is never missing messages`)
    check(eq(await part(f, partial.endNs + 1n), range(reached + 1, 1199)), `scan, ${name}: the read goes on from there, nothing missing and nothing twice`)
    check(f.messageCount === plainScan.messageCount && f.startNs === plainScan.startNs && f.endNs === plainScan.endNs && JSON.stringify(f.channels) === JSON.stringify(plainScan.channels) && eq(await part(f), range(0, 1199)), `scan, ${name}: its result is the same with a read beside it`)
  }
  {
    let offered = 0
    const pad = new Uint8Array(4000)
    const f = await open(await T.makeMcap({ count: 1200, pad: () => pad }), { onPartial: () => offered++ })
    check(f.indexed && offered === 0, 'a file with a summary is never offered in part')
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
  await fails('a file that is not MCAP', 'magic', () => open(new TextEncoder().encode('this is not an mcap file at all')))
  await fails('an empty file', 'magic', () => open(new Uint8Array(0)))
  await fails('a damaged signature', 'magic', () => open(flip(fixtures['plain, indexed'], 2, 0)))
  await fails('a file over the size cap', 'size', () => open(fixtures['plain, indexed'], { limits: { file: 1000 } }))
  const large = (bytes) => T.openMcap({ size: bytes, read: async () => new Uint8Array(8) }).then(() => '', (e) => `${e.code}: ${e.message}`)
  const said = await large(2.04 * 1024 ** 3)
  check(/^size: This recording is 2\.04 GB; ROCO reads files up to 2 GB\. Cut it into shorter recordings/.test(said) && said.includes('mcap filter long.mcap --start <time> --end <time> -o part.mcap'), `a file over the size cap: the message names the size, the cap and what to do (${said})`)
  check(/^magic: /.test(await large(2 * 1024 ** 3)), 'a file of exactly the size cap is looked at')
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
  const wb = await rolldown({ input: fileURLToPath(new URL('src/workers/topicWorker.ts', root)), logLevel: 'silent', transform: { define: { 'import.meta.env.BASE_URL': '"/"' } } })
  const workerCode = (await wb.generate({ format: 'esm' })).output[0].code
  await wb.close()
  check(!usesEvalText(workerCode), 'the bundled recording worker (with the MCAP, zstd and lz4 libraries) uses no eval and no new Function')
  // every package the worker bundles has a licence notice: Vite lists only the page's, so add-licenses adds the worker's by name
  {
    const { WORKER_PACKAGES, licenceFileOf } = await import('./add-licenses.mjs')
    const bundled = new Set()
    const wb2 = await rolldown({ input: fileURLToPath(new URL('src/workers/topicWorker.ts', root)), logLevel: 'silent', transform: { define: { 'import.meta.env.BASE_URL': '"/"' } } })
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
    '/big.mcap': await T.makeMcap({ summary: false, chunkSize: 100_000, count: 3000, pad: () => new Uint8Array(4000) }),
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
  // the worker's protocol edge cases: a close during a read, a continue-read after the end, a failure's id, a batch that cannot be decoded
  {
    const mk = () => {
      const w = new Worker('/worker.js', { type: 'module' })
      const log = []
      let errs = 0
      w.onmessage = (e) => { if (e.data.type !== 'progress') log.push(e.data) }
      w.onerror = () => { errs++ }
      const until = async (f, ms = 4000) => {
        const t0 = performance.now()
        while (performance.now() - t0 < ms) { const i = log.findIndex(f); if (i >= 0) return log.splice(i, 1)[0]; await new Promise((r) => setTimeout(r, 5)) }
        return null
      }
      return { w, log, until, errs: () => errs }
    }
    const pause = (ms) => new Promise((r) => setTimeout(r, ms))
    const fileOf = async (name) => new File([await (await fetch(name)).blob()], name.slice(1))
    const BIG = { maxMessages: 100000, maxBytes: 1 << 30 }
    const proto = {}
    {
      const s = mk()
      s.w.postMessage({ type: 'open', file: await fileOf('/p.mcap') })
      proto.closeOpened = (await s.until((m) => m.type === 'opened'))?.type ?? null
      s.w.postMessage({ type: 'read', id: 1, fromNs: 0n, ...BIG })
      s.w.postMessage({ type: 'close' })
      await pause(600)
      proto.closeTypes = s.log.map((m) => m.type + (m.code ? ':' + m.code : ''))
      s.w.terminate()
    }
    {
      const s = mk()
      const ask = async (m, type) => { s.w.postMessage(m); return await s.until((r) => r.type === type) }
      await ask({ type: 'open', file: await fileOf('/z.mcap') }, 'opened')
      const all = await ask({ type: 'read', id: 1, fromNs: 0n, ...BIG }, 'batch')
      const again = await ask({ type: 'read', id: 2, ...BIG }, 'batch')
      proto.ended = { count: all?.messages.length ?? -1, end: all?.end ?? null, againCount: again?.messages.length ?? -1, againEnd: again?.end ?? null }
      await ask({ type: 'open', file: await fileOf('/p.mcap') }, 'opened')
      const fresh = await ask({ type: 'read', id: 3, ...BIG }, 'batch')
      proto.fresh = { count: fresh?.messages.length ?? -1, first: fresh?.messages[0]?.logNs ?? null }
      s.w.postMessage({ type: 'close' })
      const none = await ask({ type: 'read', id: 4, ...BIG }, 'failed')
      proto.noFile = none ? { id: none.id ?? null, code: none.code } : null
      const bad = await ask({ type: 'open', file: await fileOf('/bad.mcap') }, 'failed')
      proto.badOpen = bad ? { hasId: 'id' in bad, code: bad.code } : null
      s.w.terminate()
    }
    {
      const s = mk()
      const times = (b) => b.messages.map((m) => Number((m.logNs - ${T0}n) / ${STEP}n))
      // a file being scanned: a read asked for before the scan ends is answered before it ends, and goes on after it
      const all = []
      s.w.addEventListener('message', (e) => all.push(e.data))
      s.w.postMessage({ type: 'open', file: await fileOf('/big.mcap') })
      s.w.postMessage({ type: 'read', id: 1, fromNs: ${T0}n + 50n * ${STEP}n, toNs: ${T0}n + 999999n * ${STEP}n, ...BIG })
      await s.until((m) => m.type === 'opened', 15000)
      const b1 = await s.until((m) => m.type === 'batch')
      const step = (ns) => Number((ns - ${T0}n) / ${STEP}n)
      proto.scan = { order: all.map((m) => m.type).filter((t) => t !== 'progress' && t !== 'scanning'), scanning: all.filter((m) => m.type === 'scanning').map((m) => ({ topics: m.channels.length, fraction: m.fraction })), xs: times(b1), end: b1.end, reached: step(b1.reachedNs + 1n) - 1 }
      s.w.postMessage({ type: 'read', id: 2, fromNs: b1.reachedNs + 1n, ...BIG })
      const b2 = await s.until((m) => m.type === 'batch')
      proto.scan.rest = times(b2)
      // two reads right after each other: the first is in progress when the second arrives
      s.w.postMessage({ type: 'read', id: 3, fromNs: 0n, ...BIG })
      s.w.postMessage({ type: 'read', id: 4, fromNs: ${T0}n + 10n * ${STEP}n, toNs: ${T0}n + 20n * ${STEP}n, back: true, channelIds: [b1.messages[0].channelId], ...BIG })
      const b4 = await s.until((m) => m.type === 'batch' && m.id === 4)
      s.w.postMessage({ type: 'read', id: 5, fromNs: ${T0}n + 10n * ${STEP}n, toNs: ${T0}n + 20n * ${STEP}n, maxMessages: 4, maxBytes: 1 << 20 })
      const b5 = await s.until((m) => m.type === 'batch' && m.id === 5)
      proto.newest = { ids: all.filter((m) => m.type === 'batch').map((m) => m.id), xs: times(b4), end: b4.end, reached: step(b4.reachedNs), part: times(b5), partEnd: b5.end, partReached: step(b5.reachedNs + 1n) - 1 }
      s.w.terminate()
    }
    {
      const s = mk()
      s.w.postMessage({ type: 'live-records', records: [null] })
      proto.badAck = (await s.until((m) => m.type === 'live-ack', 1500))?.type ?? null
      proto.badNote = (await s.until((m) => m.type === 'live-failed', 1500))?.message ?? null
      s.w.postMessage({ type: 'live-channels', channels: [{ id: 1, topic: '/a', type: 'check/X', schema: ${JSON.stringify(T.FIXTURE_SCHEMA)}, schemaEncoding: 'ros2msg', encoding: 'cdr' }] })
      s.w.postMessage({ type: 'live-inspect', ids: [1] })
      s.w.postMessage({ type: 'live-records', records: [{ channelId: 1, receiveNs: 1n, data: new Uint8Array(${JSON.stringify(Array.from(T.encode(T.FIXTURE_SCHEMA, { x: 5 })))}) }] })
      proto.goodAck = (await s.until((m) => m.type === 'live-ack', 1500))?.type ?? null
      const r = await s.until((m) => m.type === 'live-result', 1500)
      proto.goodLatest = r?.result.latest.length ?? -1
      proto.errs = s.errs()
      s.w.terminate()
    }
    out.proto = proto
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
    const px = out.proto
    check(px?.closeOpened === 'opened' && px.closeTypes.length === 1 && px.closeTypes[0] === 'batch', `a close sent during a read is queued behind it: the read answers with a batch and nothing fails (${px?.closeTypes?.join(', ')})`)
    check(px?.ended?.count === 500 && px.ended.end === true && px.ended.againCount === 0 && px.ended.againEnd === true, `a continue-read after the end answers empty and at the end, not from the start (${JSON.stringify(px?.ended)})`)
    check(px?.fresh?.count === 500 && px.fresh.first === T0, `a continue-read on a newly opened file starts at its beginning (${px?.fresh?.count})`)
    check(px?.noFile?.id === 4 && px.noFile.code === 'corrupt', `a read with no file open fails with that read's id (${JSON.stringify(px?.noFile)})`)
    check(px?.badOpen?.hasId === false && px.badOpen.code === 'magic', `a failed open carries no id (${JSON.stringify(px?.badOpen)})`)
    const upTo = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i).join()
    check(px?.scan?.order.slice(0, 2).join() === 'batch,opened' && px.scan.scanning.length > 0 && px.scan.scanning.every((x) => x.topics === 3 && x.fraction < 1), `a file being scanned is played before the scan ends (${px?.scan?.order.join()}; ${JSON.stringify(px?.scan?.scanning)})`)
    check(px?.scan?.reached > 50 && px.scan.reached < 2999 && px.scan.end === true && px.scan.xs.join() === upTo(50, px.scan.reached), `that read says how far it came (message ${px?.scan?.reached}) and has every message up to there`)
    check(px?.scan?.rest.join() === upTo(px?.scan?.reached + 1, 2999), 'the next read goes on from there to the end of the file')
    check(px?.newest?.ids.join() === '1,2,4,5', `a newer read ends the one in progress, which sends nothing (answers of reads ${px?.newest?.ids.join()})`)
    check(px?.newest?.xs.join() === '20,17,14,11' && px.newest.end === true && px.newest.reached === 10, `the worker reads one channel of a range backwards and says it is done down to its start (${px?.newest?.xs.join()})`)
    check(px?.newest?.part.join() === '10,11,12,13' && px.newest.partEnd === false && px.newest.partReached === 12, `a batch that is full says how far it is complete (${px?.newest?.part.join()}, up to ${px?.newest?.partReached})`)
    check(px?.badAck === 'live-ack' && px.badNote !== null && px.badNote.length > 20, `a live batch that cannot be decoded is still acknowledged and reported as a note (${px?.badNote})`)
    check(px?.goodAck === 'live-ack' && px.goodLatest === 1 && px.errs === 0, `the worker keeps decoding after it, and the page sees no worker error (latest ${px?.goodLatest}, errors ${px?.errs})`)
    const bad = out['/bad.mcap']?.opened
    check(bad?.type === 'failed' && bad.code === 'magic' && bad.message.length > 30, 'a file that is not MCAP gives a plain failure message from the worker, not a crash')
    check(violations.length === 0, `no policy violations on the page (${violations.join(', ')})`)
  } finally {
    await browser.close()
    server.close()
  }
}

// --- saved layouts: what is kept, what an imported file may hold, and what applying one does --------------------------------
{
  const RK = 'unitree_g1'
  const mk = (over = {}) => ({
    version: 1,
    robotKey: RK,
    name: 'Walk',
    panels: [
      { kind: 'inspector', topic: '/a' },
      { kind: 'plot', window: 10, fields: [{ topic: '/a', path: 'position[0]', mode: 'raw', degrees: true }, { topic: '/b', path: 'x', mode: 'rate', degrees: false }] },
      { kind: 'model', topic: '/a' },
    ],
    shown: [{ topic: '/a', maxHz: 50 }, { topic: '/b', maxHz: 10 }],
    ...over,
  })
  const store = (opts = {}) => {
    const data = new Map()
    return {
      data,
      getItem: (k) => {
        if (opts.throwGet) throw new Error('blocked')
        return data.has(k) ? data.get(k) : null
      },
      setItem: (k, v) => {
        if (opts.throwSet) throw new Error('quota')
        data.set(k, v)
      },
      raw: () => (data.has(T.LAYOUT_STORAGE_KEY) ? data.get(T.LAYOUT_STORAGE_KEY) : null),
    }
  }
  const same2 = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const importText = (st, text, rk = RK) => {
    const c = T.validateLayout(text, rk)
    return c.ok ? T.saveLayout(st, c.layout) : c
  }

  // the file: written, read back, identical
  const good = mk()
  const back = T.validateLayout(T.layoutToJson(good), RK)
  check(back.ok && same2(back.layout, good), 'layout: written as a file and read back, it is identical')
  check(T.validateLayout(T.layoutToJson(good)).ok, 'layout: with no robot named, the file is read for any robot')

  // the store: save, load, same name replaces, 20 per robot
  {
    const st = store()
    check(T.loadLayouts(st, RK).layouts.length === 0 && !T.loadLayouts(st, RK).broken, 'layout store: nothing stored lists nothing, and is not broken')
    const r1 = T.saveLayout(st, good)
    check(r1.ok && !r1.replaced && same2(T.loadLayouts(st, RK).layouts, [good]), 'layout store: a saved layout is listed, equal to what was saved')
    const changed = mk({ shown: [{ topic: '/z', maxHz: 5 }], panels: [] })
    const r2 = T.saveLayout(st, changed)
    check(r2.ok && r2.replaced && same2(T.loadLayouts(st, RK).layouts, [changed]), 'layout store: the same name replaces, it does not add')
    check(T.loadLayouts(st, 'other_robot').layouts.length === 0, 'layout store: another robot lists none of them')
    T.saveLayout(st, mk({ robotKey: 'other_robot', name: 'Walk' }))
    check(T.loadLayouts(st, 'other_robot').layouts.length === 1 && T.loadLayouts(st, RK).layouts.length === 1, 'layout store: two robots keep their lists apart, even with the same name')
    for (let i = 0; i < 19; i++) T.saveLayout(st, mk({ name: `L${i}` }))
    check(T.loadLayouts(st, RK).layouts.length === 20, 'layout store: 20 layouts are kept for a robot')
    const before = st.raw()
    const r21 = T.saveLayout(st, mk({ name: 'one too many' }))
    check(!r21.ok && r21.message.length > 20 && st.raw() === before, 'layout store: the 21st layout is refused with a message, and the stored text is byte-identical')
    check(T.saveLayout(st, mk({ name: 'L3', shown: [] })).ok, 'layout store: at 20, an existing name can still be replaced')
    const del = T.deleteLayout(st, RK, 'L3')
    check(del.ok && T.loadLayouts(st, RK).layouts.length === 19 && T.loadLayouts(st, 'other_robot').layouts.length === 1, 'layout store: delete removes one layout of this robot and no other')
    const before2 = st.raw()
    check(!T.deleteLayout(st, RK, 'never saved').ok && st.raw() === before2, 'layout store: deleting a name that is not there says so and writes nothing')
  }

  // a stored value that is not good is neither read nor overwritten
  for (const [what, text] of [
    ['not JSON', 'not json'],
    ['an array', '[]'],
    ['a robot with a layout of another robot', JSON.stringify({ [RK]: [mk({ robotKey: 'x' })] })],
    ['a layout with an unknown key', JSON.stringify({ [RK]: [{ ...mk(), extra: 1 }] })],
    ['a list that is not a list', JSON.stringify({ [RK]: {} })],
    ['two layouts of one name', JSON.stringify({ [RK]: [mk({ name: 'Walk' }), mk({ name: 'Walk' })] })],
    ['21 layouts for one robot', JSON.stringify({ [RK]: Array.from({ length: 21 }, (_, i) => mk({ name: `n${i}` })) })],
  ]) {
    const st = store()
    st.data.set(T.LAYOUT_STORAGE_KEY, text)
    const l = T.loadLayouts(st, RK)
    const r = T.saveLayout(st, mk({ name: 'new' }))
    const d = T.deleteLayout(st, RK, 'Walk')
    check(l.broken && l.layouts.length === 0 && !r.ok && r.message.length > 20 && !d.ok && st.raw() === text, `layout store: a stored value that is ${what} is ignored, a save and a delete refuse, and it stays byte-identical`)
  }
  {
    const st = store({ throwSet: true })
    const r = T.saveLayout(st, good)
    check(!r.ok && /would not store/.test(r.message) && !/quota/.test(r.message) && st.raw() === null, 'layout store: a browser that refuses to store gives a plain message (not its error text)')
    const g = store({ throwGet: true })
    check(T.loadLayouts(g, RK).broken && !T.saveLayout(g, good).ok, 'layout store: a browser that refuses to read lists none and saves nothing')
  }
  check(T.loadLayouts(store(), '__proto__').layouts.length === 0 && T.loadLayouts(store(), 'constructor').layouts.length === 0, 'layout store: a robot key like __proto__ or constructor is only a key')

  // an imported file: each of these gives a plain message and writes nothing
  const SECRET = 'ZZSECRETZZ'
  const json = (o) => JSON.stringify(o)
  const field = (i) => ({ topic: `/t${i % 3}`, path: `p${i}`, mode: 'raw', degrees: false })
  const panelOf = (n) => Array.from({ length: n }, (_, i) => ({ kind: 'inspector', topic: `/t${i}` }))
  const padTo = (text, bytes) => text + ' '.repeat(bytes - Buffer.byteLength(text))
  const negatives = [
    ['256 kB and one byte', padTo(json(mk()), 256 * 1024 + 1)],
    ['25 panels', json(mk({ panels: panelOf(25) }))],
    ['65 fields in one panel', json(mk({ panels: [{ kind: 'plot', window: 10, fields: Array.from({ length: 65 }, (_, i) => field(i)) }] }))],
    ['65 fields over two panels', json(mk({ panels: [{ kind: 'plot', window: 10, fields: Array.from({ length: 33 }, (_, i) => field(i)) }, { kind: 'plot', window: 10, fields: Array.from({ length: 32 }, (_, i) => field(40 + i)).concat([field(99)]) }] }))],
    ['a string of 201 characters', json(mk({ name: 'n'.repeat(201) }))],
    ['a topic of 300 characters', json(mk({ shown: [{ topic: '/' + 'a'.repeat(300), maxHz: 5 }] }))],
    ['an unknown key at the top', json({ ...mk(), [SECRET]: 1 })],
    ['an unknown key in a panel', json(mk({ panels: [{ kind: 'inspector', topic: '/a', [SECRET]: 1 }] }))],
    ['an unknown key in a field', json(mk({ panels: [{ kind: 'plot', window: 10, fields: [{ ...field(0), [SECRET]: 1 }] }] }))],
    ['an unknown key in a shown topic', json(mk({ shown: [{ topic: '/a', maxHz: 5, [SECRET]: 1 }] }))],
    ['a missing key', json({ version: 1, robotKey: RK, name: 'x', panels: [] })],
    ['markup in the name', json(mk({ name: `<script>alert('${SECRET}')</script>` }))],
    ['a > in a topic', json(mk({ shown: [{ topic: `/a>${SECRET}`, maxHz: 5 }] }))],
    ['a < in a path', json(mk({ panels: [{ kind: 'plot', window: 10, fields: [{ ...field(0), path: `a<${SECRET}` }] }] }))],
    ['broken JSON', `{"version": 1, "name": "${SECRET}"`],
    ['an array', '[]'],
    ['null', 'null'],
    ['a number', '42'],
    ['version 2', json(mk({ version: 2 }))],
    ['version "1"', json(mk({ version: '1' }))],
    ['an empty name', json(mk({ name: '' }))],
    ['a blank name', json(mk({ name: '   ' }))],
    ['an empty robot key', json(mk({ robotKey: '' }))],
    ['a window of 7', json(mk({ panels: [{ kind: 'plot', window: 7, fields: [] }] }))],
    ['a window "10"', json(mk({ panels: [{ kind: 'plot', window: '10', fields: [] }] }))],
    ['a rate of 0', json(mk({ shown: [{ topic: '/a', maxHz: 0 }] }))],
    ['a rate of 1001', json(mk({ shown: [{ topic: '/a', maxHz: 1001 }] }))],
    ['a rate of 0.09', json(mk({ shown: [{ topic: '/a', maxHz: 0.09 }] }))],
    ['a rate that is text', json(mk({ shown: [{ topic: '/a', maxHz: '5' }] }))],
    ['65 shown topics', json(mk({ shown: Array.from({ length: 65 }, (_, i) => ({ topic: `/t${i}`, maxHz: 5 })) }))],
    ['a topic listed twice', json(mk({ shown: [{ topic: '/a', maxHz: 5 }, { topic: '/a', maxHz: 6 }] }))],
    ['a panel kind that is not known', json(mk({ panels: [{ kind: 'publish', topic: '/cmd' }] }))],
    ['a panel that is not an object', json(mk({ panels: ['x'] }))],
    ['a mode that is not known', json(mk({ panels: [{ kind: 'plot', window: 10, fields: [{ ...field(0), mode: 'fft' }] }] }))],
    ['degrees as text', json(mk({ panels: [{ kind: 'plot', window: 10, fields: [{ ...field(0), degrees: 'yes' }] }] }))],
    ['fields that are not a list', json(mk({ panels: [{ kind: 'plot', window: 10, fields: {} }] }))],
    ['another robot', json(mk({ robotKey: 'someone_else' }))],
  ]
  {
    const st = store()
    T.saveLayout(st, good)
    const before = st.raw()
    for (const [what, text] of negatives) {
      const r = importText(st, text)
      check(!r.ok && typeof r.message === 'string' && r.message.length > 15 && !r.message.includes(SECRET) && !/[<>]/.test(r.message) && st.raw() === before, `layout import: ${what} is refused with a plain message that repeats nothing of the file, and the store is byte-identical`)
    }
    check(importText(st, json(mk({ name: 'fresh' }))).ok && T.loadLayouts(st, RK).layouts.length === 2, 'layout import: a good file is kept (the refusals above did not change the rules for it)')
  }

  // at the limit, a file passes
  check(T.validateLayout(padTo(json(mk()), 256 * 1024), RK).ok, 'layout limit: a file of exactly 256 kB passes')
  check(T.validateLayout(json(mk({ panels: panelOf(24) })), RK).ok, 'layout limit: 24 panels pass')
  check(T.validateLayout(json(mk({ panels: [{ kind: 'plot', window: 10, fields: Array.from({ length: 64 }, (_, i) => field(i)) }] })), RK).ok, 'layout limit: 64 fields pass')
  check(T.validateLayout(json(mk({ name: 'n'.repeat(200) })), RK).ok, 'layout limit: a string of 200 characters passes')
  check(T.validateLayout(json(mk({ shown: Array.from({ length: 64 }, (_, i) => ({ topic: `/t${i}`, maxHz: i === 0 ? 0.1 : i === 1 ? 1000 : 5 })) })), RK).ok, 'layout limit: 64 shown topics, with rates of 0.1 and 1000 Hz, pass')
  check(T.validateLayout(json(mk({ panels: [{ kind: 'plot', window: 5, fields: [] }, { kind: 'plot', window: 60, fields: [] }] })), RK).ok, 'layout limit: the windows 5 and 60 pass')
  check(T.validateLayout(json(mk({ name: 'ü ß 日本 – ok' })), RK).ok && T.validateLayout(json(mk({ name: 'a & b "quoted"' })), RK).ok, 'layout limit: a name with accents, other scripts, & and quotes passes (only < and > are refused)')
  check(!T.validateLayout(json(mk({ name: 'é'.repeat(201) })), RK).ok, 'layout limit: 201 accented characters are refused')
  check(!T.validateLayout('x'.repeat(10), RK).ok && !T.validateLayout(undefined, RK).ok, 'layout import: text that is not a layout, or not text at all, is refused')

  // from the workbench and back
  {
    const state = {
      shown: [{ topic: '/a', maxHz: 20 }, { topic: '/b', maxHz: 5 }],
      plotted: [{ topic: '/a', path: 'position[0]' }, { topic: '/b', path: 'yaw' }],
      windowS: 30,
      opts: { '/a|position[0]': { mode: 'average', degrees: false } },
      inspected: '/b',
      jointTopic: '/a',
    }
    const l = T.layoutFromState(state, RK, 'now', (path) => ({ mode: 'raw', degrees: T.isAngleField(path) }))
    check(T.checkLayoutObject(l, RK).ok, 'layout from the workbench: what is captured is itself a good layout')
    const pl = l.panels.find((p) => p.kind === 'plot')
    check(l.panels[0].kind === 'inspector' && l.panels[0].topic === '/b' && pl.window === 30 && pl.fields.length === 2, 'layout from the workbench: the inspected topic, the window and every plotted field')
    check(pl.fields[0].mode === 'average' && pl.fields[0].degrees === false && pl.fields[1].mode === 'raw' && pl.fields[1].degrees === true, 'layout from the workbench: a field with options keeps them; one without gets the plot\'s own default (an angle in degrees)')
    check(same2(l.shown, state.shown), 'layout from the workbench: every shown topic with its rate')
    check(same2(l.panels[2], { kind: 'model', topic: '/a' }) && l.panels.length === 3, 'layout from the workbench: the topic that moves the 3D model')
    check(T.layoutFromState({ ...state, plotted: [], inspected: null, jointTopic: null }, RK, 'n', () => ({ mode: 'raw', degrees: false })).panels.length === 0, 'layout from the workbench: nothing plotted and nothing inspected is no panel')
  }

  // applying a layout to the workbench: as few changes as possible
  const target = (shown, plotted, { refuse = false } = {}) => {
    const log = []
    const st = { shown: shown.map((t) => ({ topic: t, maxHz: 50 })), plotted: plotted.map((k) => ({ topic: k.split('|')[0], path: k.split('|')[1] })) }
    return {
      log,
      setRate(t, hz) {
        for (const x of st.shown) if (x.topic === t) x.maxHz = hz
      },
      liveState: () => JSON.parse(JSON.stringify(st)),
      show(t, hz = 50) {
        log.push(`show ${t} ${hz}`)
        st.shown.push({ topic: t, maxHz: hz })
      },
      hide(t) {
        log.push(`hide ${t}`)
        st.shown = st.shown.filter((s) => s.topic !== t)
        st.plotted = st.plotted.filter((p) => p.topic !== t)
      },
      plot(t, p) {
        log.push(`plot ${t}|${p}`)
        if (refuse) return false
        if (!st.shown.some((s) => s.topic === t)) st.shown.push({ topic: t, maxHz: 50 })
        st.plotted.push({ topic: t, path: p })
        return true
      },
      unplot(t, p) {
        log.push(`unplot ${t}|${p}`)
        st.plotted = st.plotted.filter((x) => !(x.topic === t && x.path === p))
      },
    }
  }
  {
    const t = target([], [])
    const r = T.applyLayout(t, good)
    check(t.log.join('; ') === 'show /a 50; show /b 10; plot /a|position[0]; plot /b|x', `layout apply: an empty workbench shows both topics at the saved rates and plots both fields (${t.log.join('; ')})`)
    check(r.windowS === 10 && r.inspect === '/a' && r.notPlotted === 0 && same2(r.opts, { '/a|position[0]': { mode: 'raw', degrees: true }, '/b|x': { mode: 'rate', degrees: false } }), 'layout apply: the window, the inspected topic and the options of each field come back')
    const again = target([], [])
    T.applyLayout(again, good)
    const t2 = target(['/a', '/b'], ['/a|position[0]', '/b|x'])
    t2.setRate('/b', 10)
    T.applyLayout(t2, good)
    check(t2.log.length === 0, `layout apply: a workbench that already shows it is not touched at all (${t2.log.join('; ')})`)
  }
  {
    // /a is in both: it keeps its subscription and its plot; /c goes; /b comes
    const t = target(['/a', '/c'], ['/a|position[0]', '/c|q'])
    const r = T.applyLayout(t, good)
    check(t.log.join('; ') === 'hide /c; show /b 10; plot /b|x', `layout apply: a topic in both is neither hidden nor shown again, so it keeps its subscription and its points (${t.log.join('; ')})`)
    check(r.opts['/a|position[0]'] && r.opts['/b|x'], 'layout apply: the options are set for a field that was plotted already too')
  }
  {
    const t = target(['/a', '/b'], ['/a|position[0]', '/a|position[1]', '/b|x'])
    t.setRate('/b', 10)
    T.applyLayout(t, good)
    check(t.log.join('; ') === 'unplot /a|position[1]', `layout apply: a field the layout does not plot is removed, and a topic that stays is kept (${t.log.join('; ')})`)
  }
  {
    // /b is shown at 50 Hz and the layout wants 5: only that topic is asked again
    const t3 = target(['/a', '/b'], ['/a|position[0]', '/b|x'])
    t3.setRate('/b', 50)
    t3.log.length = 0
    T.applyLayout(t3, mk({ panels: [{ kind: 'plot', window: 10, fields: [{ topic: '/a', path: 'position[0]', mode: 'raw', degrees: true }, { topic: '/b', path: 'x', mode: 'raw', degrees: false }] }], shown: [{ topic: '/a', maxHz: 50 }, { topic: '/b', maxHz: 5 }] }))
    check(t3.log.join('; ') === 'show /b 5', `layout apply: a shared topic shown at another rate is asked for the layout's rate, and no other topic is touched (${t3.log.join('; ')})`)
  }
  {
    // 64 topics are listed, so a plotted field on a 65th is not plotted (the store would list it, the source would not subscribe it)
    const shown = Array.from({ length: 64 }, (_, i) => ({ topic: `/t${i}`, maxHz: 5 }))
    const l = mk({ panels: [{ kind: 'plot', window: 10, fields: [{ topic: '/t0', path: 'x', mode: 'raw', degrees: false }, { topic: '/over', path: 'x', mode: 'raw', degrees: false }] }], shown })
    const t = target([], [])
    const r = T.applyLayout(t, l)
    check(r.notPlotted === 1 && !t.log.some((x) => x.includes('/over')) && t.log.includes('plot /t0|x'), `layout apply: a field of a topic past the 64 shown ones is counted and not plotted (${r.notPlotted})`)
  }
  {
    const t = target(['/a', '/c', '/d'], ['/c|q'])
    T.applyLayout(t, mk({ panels: [], shown: [] }))
    check(t.log.join('; ') === 'hide /a; hide /c; hide /d', `layout apply: a layout that shows nothing hides what is shown (${t.log.join('; ')})`)
  }
  {
    const t = target([], [], { refuse: true })
    const r = T.applyLayout(t, good)
    check(r.notPlotted === 2 && Object.keys(r.opts).length === 0, 'layout apply: a field the plot would not take is counted, and gets no options')
  }
  {
    // a topic that only a plot, the inspector or the 3D model names is shown too, at the default rate
    const l = mk({ panels: [{ kind: 'plot', window: 5, fields: [{ topic: '/p', path: 'v', mode: 'raw', degrees: false }] }, { kind: 'model', topic: '/m' }], shown: [] })
    const want = T.stateFromLayout(l)
    check(same2(want.shown, [{ topic: '/p', maxHz: 50 }, { topic: '/m', maxHz: 50 }]) && want.windowS === 5 && want.inspect === null && want.model === '/m', 'layout state: a topic only a plot or the 3D model names is shown at the default rate')
    const r = T.applyLayout(target([], []), mk({ panels: [{ kind: 'model', topic: '/m' }], shown: [] }))
    check(r.model === '/m', 'layout apply: says which topic moves the 3D model')
    check(T.applyLayout(target([], []), mk({ panels: [], shown: [] })).model === null, 'layout apply: a layout with no model panel moves no model')
  }
}

// --- moving the 3D model with a topic: the suggestion, the file, the storage, the order audit and the pose --------------------
{
  const G1 = T.G1_29DOF_PROFILE.joints
  const g1Names = G1.map((j) => j.id)
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const near = (a, b) => Math.abs(a - b) < 1e-12
  const pairs = (links) => Object.fromEntries(links.map((l) => [l.joint, l.source]))
  const J = (id, over = {}) => ({ id, ...over })
  const L = (joint, source, over = {}) => ({ joint, source, sign: 1, offset: 0, unit: 'rad', ...over })
  // a fixed shuffle, so the result can be worked out by hand and is the same every time
  const shuffled = (list) => list.map((_, i) => list[(i * 11 + 3) % list.length])

  // the topic's joints
  const js = T.readJoints('sensor_msgs/msg/JointState', roundTrip(JOINT, { ...jointMsg, name: g1Names }))
  check(js.names.length === 29 && eq(js.names, g1Names) && near(js.positions[28], 2.8), 'mapping: a decoded JointState gives its 29 names and positions')
  check(eq(T.readJoints('sensor_msgs/msg/JointState', { name: ['a', 'b', 'a', ''], position: [1] }), { names: ['a', 'b'], positions: [1, NaN] }) && Number.isNaN(T.readJoints('sensor_msgs/msg/JointState', { name: ['a', 'b'], position: [1] }).positions[1]), 'mapping: a name twice counts once, an empty name does not count, and a joint with no position has none (not 0)')
  const low = T.readJoints('unitree_hg/msg/LowState', { motor_state: [{ q: 0.5 }, { q: 'x' }, null] })
  check(eq(low.names, ['motor_state[0]', 'motor_state[1]', 'motor_state[2]']) && low.positions[0] === 0.5 && Number.isNaN(low.positions[1]) && Number.isNaN(low.positions[2]), 'mapping: a LowState gives one joint per motor, named by its path')
  check(eq(T.readJoints('tf2_msgs/msg/TFMessage', { transforms: [{ child_frame_id: 'a' }, { child_frame_id: 'b' }] }).names, ['a', 'b']), 'mapping: a TFMessage gives its child frames')
  check(T.readJoints('std_msgs/msg/String', { name: ['a'] }) === null && T.readJoints('sensor_msgs/msg/JointState', {}) === null && T.sourceKind('constructor') === null, 'mapping: another type, or a message without the field, names no joints')
  check(T.readJoints('sensor_msgs/msg/JointState', { name: Array.from({ length: 600 }, (_, i) => `j${i}`), position: [] }).names.length === 512, 'mapping: at most 512 joints are read from a message')
  check(['nav_msgs/msg/Odometry', 'sensor_msgs/msg/Imu'].every((t) => T.sourceKind(t) === 'base'), 'mapping: Odometry and Imu are for the base')

  // the suggestion
  const all29 = T.suggestJointStateMapping(shuffled(g1Names), G1)
  check(all29.length === 29 && all29.every((l) => l.joint === l.source && l.sign === 1 && l.offset === 0 && l.unit === 'rad'), 'mapping: a JointState with the G1 names in any order maps 29 of 29, each to its own joint')
  const arm = [J('shoulder_pan_joint'), J('elbow_joint'), J('Wrist-1'), J('rail', { slides: true })]
  const sug = T.suggestJointStateMapping(['robot/elbow', 'robot/shoulder_pan_joint', 'robot/wrist_1_joint', 'rail', 'gripper'], arm)
  check(eq(pairs(sug), { shoulder_pan_joint: 'robot/shoulder_pan_joint', elbow_joint: 'robot/elbow', 'Wrist-1': 'robot/wrist_1_joint', rail: 'rail' }), 'mapping: a robot/ prefix, a missing _joint and other punctuation still find the right joint')
  check(sug.find((l) => l.joint === 'rail').unit === 'm', 'mapping: a sliding joint is read in metres')
  const two = T.suggestJointStateMapping(['left/elbow', 'right/elbow', 'Elbow_Joint'], [J('elbow_joint')])
  check(eq(pairs(two), { elbow_joint: 'Elbow_Joint' }), 'mapping: of several topic joints that mean one model joint only one is kept, the closest name')
  check(eq(pairs(T.suggestJointStateMapping(['left/elbow', 'right/elbow'], [J('elbow_joint')])), { elbow_joint: 'left/elbow' }), 'mapping: two equally good topic joints: the first is kept, not both')
  check(eq(pairs(T.suggestJointStateMapping(['elbow'], [J('elbow_joint'), J('Elbow')])), { elbow_joint: 'elbow' }), 'mapping: one topic joint is never given to two model joints')
  check(eq(pairs(T.suggestJointStateMapping(['elbow_joint', 'elbow'], [J('elbow'), J('elbow_joint')])), { elbow: 'elbow', elbow_joint: 'elbow_joint' }), 'mapping: an exact name goes before a looser match')
  check(T.suggestJointStateMapping(['joint_1', '/', ''], G1).length === 0, 'mapping: names that mean no joint of the model are not matched')
  const motors = Array.from({ length: 35 }, (_, i) => `motor_state[${i}]`)
  const lowMap = T.suggestLowStateMapping(motors, G1)
  check(lowMap.length === 29 && lowMap.every((l) => l.source === `motor_state[${G1.find((j) => j.id === l.joint).sdkMotorIndex}]`), 'mapping: a LowState maps by the motor number of the G1 profile, 29 of 29')
  check(T.suggestLowStateMapping(motors.slice(0, 10), G1).length === 10 && T.suggestLowStateMapping(motors, [J('a', { sdkMotorIndex: -1 }), J('b'), J('c', { sdkMotorIndex: 2 }), J('d', { sdkMotorIndex: 2 })]).length === 1, 'mapping: a joint with no motor, a motor the message does not have, or a motor already taken is left out')
  check(eq([...T.matchNames(['robot/pelvis', 'map'], ['pelvis', 'torso_link'])], [['pelvis', 'robot/pelvis']]), 'mapping: a frame finds the link it means')

  // the line about the motors of a LowState
  {
    const three = [J('hip'), J('knee'), J('foot')]
    const byFile = three.map((j, i) => ({ ...j, name: j.id, sdkMotorIndex: i }))
    const tied = (names) => T.matchMotorSlots(byFile, names)
    const note = (names) => {
      const m = tied(names)
      const s = T.suggestLowStateMapping(motors, m.joints)
      return T.motorNote('fileOrder', m.match, s, s)
    }
    const old = T.suggestLowStateMapping(motors, byFile)
    check(T.motorNote(undefined, undefined, old, old) === null && T.motorNote('fixed', undefined, old, old) === null, 'motor note: none for a robot with a fixed motor order')
    for (const m of [undefined, tied([]).match]) {
      const n = T.motorNote('fileOrder', m, old, old)
      check(n.warn && /^Motor order not checked: LowState has no joint names/.test(n.text), 'motor note: without motor names from the bridge the order is said to be unchecked')
    }
    const named = note(['knee', 'hip', 'foot'])
    check(!named.warn && /^Joints matched to motors by name/.test(named.text), `motor note: motors the bridge named are not called unchecked (${named.text})`)
    const less = note(['knee', 'hip'])
    check(less.warn && /1 joint is not in the bridge’s motor list and shows no data: foot\./.test(less.text), `motor note: a joint the bridge has no motor for is named (${less.text})`)
    const now = tied(['knee', 'hip', 'foot'])
    const right = T.suggestLowStateMapping(motors, now.joints)
    const stale = T.motorNote('fileOrder', now.match, old, right)
    check(stale.warn && /^Not every joint reads the motor the bridge names for it\./.test(stale.text), `motor note: a mapping kept from before the bridge named its motors is not called matched by name (${stale.text})`)
    check(!T.motorNote('fileOrder', now.match, right.map((l) => ({ ...l, sign: -1, offset: 1 })), right).warn, 'motor note: a changed sign or offset is not a changed motor')
  }

  // by hand
  const base = [L('a', 's1', { sign: -1, offset: 0.5, unit: 'deg' }), L('b', 's2')]
  const moved = T.relink(base, J('b'), 's1')
  check(moved.takenFrom === 'a' && eq(moved.links, [L('b', 's1')]), 'mapping by hand: a topic joint given to another joint is taken from the one that had it, which is named')
  const kept = T.relink(base, J('a'), 's9')
  check(kept.takenFrom === null && eq(kept.links.find((l) => l.joint === 'a'), L('a', 's9', { sign: -1, offset: 0.5, unit: 'deg' })), 'mapping by hand: another topic joint keeps the sign, offset and unit')
  check(eq(T.relink(base, J('a'), null).links, [L('b', 's2')]) && eq(T.relink([], J('c', { slides: true }), 's').links, [L('c', 's', { unit: 'm' })]), 'mapping by hand: none removes the link; a new one starts in the unit of its joint')
  check(eq(T.editLink(base, 'b', { sign: -1 }), [base[0], L('b', 's2', { sign: -1 })]) && eq(T.setUnit([L('a', 'x'), L('r', 'y', { unit: 'm' })], [J('a'), J('r', { slides: true })], 'deg').map((l) => l.unit), ['deg', 'm']), 'mapping by hand: one joint is changed alone; a unit for all leaves a joint that cannot have it')

  // the pose
  const sample = { names: ['s1', 's2', 's3', 's4'], positions: Float64Array.from([90, 0.25, NaN, 250]) }
  const pose = T.poseFromSample([L('a', 's1', { sign: -1, offset: 0.1, unit: 'deg' }), L('b', 's2'), L('c', 's3'), L('d', 's9'), L('e', 's4', { unit: 'mm' })], sample)
  check(near(pose.get('a'), 0.1 - Math.PI / 2) && pose.get('b') === 0.25 && near(pose.get('e'), 0.25), 'mapping: the sign, the offset and the unit (deg, mm) change the pose as computed')
  check(!pose.has('c') && !pose.has('d') && pose.size === 3, 'mapping: a joint with no number, or one that is not in the topic, is left out, not set to 0')

  // coverage
  const joints = ['a', 'b', 'c', 'd'].map((id) => J(id))
  const links4 = [L('a', 's1'), L('b', 's9'), L('c', 's3')]
  const cov = T.coverageOf(joints, links4, sample)
  check(eq(cov.rows.map((r) => r.why), ['', 'its topic joint is not in the topic', 'the topic sends no position for it', 'no topic joint is matched to it']) && cov.moving === 1, 'coverage: every joint that does not move has its own reason')
  check(eq(cov.extra, ['s2', 's4']), 'coverage: the topic joints that move nothing are listed')
  check(T.coverageNote(cov, sample) === '3 joints have no data from the topic and do not move: b, c, d.', `coverage: the line counts and names them (${T.coverageNote(cov, sample)})`)
  const cov0 = T.coverageOf(joints, links4, null)
  check(cov0.moving === 0 && cov0.rows.every((r) => r.why === 'the topic has no data yet' && r.value === null) && T.coverageNote(cov0, null) === 'The topic has no data yet.', 'coverage: before the first message no joint is said to move')
  const g1Sample = { names: g1Names, positions: new Float64Array(29) }
  check(T.coverageNote(T.coverageOf(G1, all29, g1Sample), g1Sample) === 'All 29 joints are linked to the topic.', 'coverage: all 29 joints of the G1')
  check(T.coverageNote(T.coverageOf(joints, [], { names: [], positions: [] }), { names: [], positions: [] }).includes('name no joints'), 'coverage: messages that name no joints are not called missing data')

  // the order audit (P6)
  const plainOrder = T.auditOrder(G1, T.suggestJointStateMapping(g1Names, G1), g1Names)
  check(plainOrder.moved.length === 0 && plainOrder.rows.every((r, i) => r.modelIndex === i && r.dataIndex === i && !r.moved) && plainOrder.summary === 'Same order in the model and in the topic.', 'order audit: the G1 order against itself is the same order')
  const lowOrder = T.auditOrder(G1, lowMap, motors)
  check(lowOrder.moved.length === 0 && lowOrder.rows.every((r) => r.dataIndex === r.modelIndex), 'order audit: the G1 mapping of a LowState is unchanged: joint i is motor i')
  for (const [what, list] of [['one shuffle', shuffled(g1Names)], ['another shuffle', shuffled(shuffled(g1Names))]]) {
    const a = T.auditOrder(G1, T.suggestJointStateMapping(list, G1), list)
    const want = g1Names.filter((n, i) => list.indexOf(n) !== i)
    check(eq(a.moved, want) && want.length > 20 && a.rows.every((r, i) => r.joint === g1Names[i] && r.modelIndex === i && r.dataIndex === list.indexOf(r.joint) && r.moved === want.includes(r.joint)), `order audit: ${what}: both places of every joint, and exactly the ${want.length} moved ones are named`)
    check(a.summary === `Order differs: ${want.length} joints are at another place in the topic than in the model.`, `order audit: ${what}: the summary counts them`)
  }
  const short = g1Names.slice(1)
  const sh = T.auditOrder(G1, T.suggestJointStateMapping(short, G1), short)
  check(sh.moved.length === 0 && sh.rows[0].dataIndex === null && sh.rows[1].dataIndex === 0 && sh.summary.startsWith('Same order, but the numbers differ'), 'order audit: one joint missing at the front moves the numbers, not the order')
  check(T.auditOrder(G1, [], g1Names).summary === 'No joints to compare.', 'order audit: with nothing matched there is nothing to compare')

  // the file
  const good = { version: 1, modelId: 'unitree_g1', topic: '/joint_states', joints: [L(g1Names[0], 's0', { sign: -1, offset: 0.25, unit: 'deg' }), L(g1Names[1], 's1')] }
  const back = T.validateMapping(T.mappingToJson(good), 'unitree_g1', G1)
  check(back.ok && eq(back.mapping, good), 'mapping file: export and import give the same mapping')
  const change = (f) => {
    const m = structuredClone(good)
    f(m)
    return JSON.stringify(m)
  }
  const refused = [
    ['not JSON', '{', /not valid JSON/],
    ['a list', '[]', /not a ROCO joint mapping/],
    ['another file of ROCO', JSON.stringify({ version: 1, robotKey: 'unitree_g1', name: 'x', panels: [], shown: [] }), /not a ROCO joint mapping/],
    ['one more key', change((m) => (m.publish = true)), /not a ROCO joint mapping/],
    ['a missing key', change((m) => delete m.topic), /not a ROCO joint mapping/],
    ['another version', change((m) => (m.version = 2)), /version/],
    ['another model', change((m) => (m.modelId = 'other')), /another model/],
    ['a topic with markup', change((m) => (m.topic = '<img>')), /angle bracket/],
    ['joints that are no list', change((m) => (m.joints = {})), /not a list/],
    ['too many joints', change((m) => (m.joints = Array.from({ length: 513 }, (_, i) => L(`j${i}`, `s${i}`)))), /more than 512/],
    ['a joint with one more key', change((m) => (m.joints[0].command = 1)), /missing or unknown keys/],
    ['a joint name that is no text', change((m) => (m.joints[0].joint = 5)), /joint name/],
    ['an empty topic joint', change((m) => (m.joints[0].source = ' ')), /joint name/],
    ['a sign of 0', change((m) => (m.joints[0].sign = 0)), /sign/],
    ['an offset out of range', change((m) => (m.joints[0].offset = 1001)), /offset/],
    ['an offset that is text', change((m) => (m.joints[0].offset = '0')), /offset/],
    ['an unknown unit', change((m) => (m.joints[0].unit = 'turns')), /unit/],
    ['a model joint twice', change((m) => (m.joints[1].joint = m.joints[0].joint)), /twice/],
    ['a topic joint twice', change((m) => (m.joints[1].source = m.joints[0].source)), /topic joint twice/],
    ['a joint this model does not have', change((m) => (m.joints[0].joint = 'tail')), /does not have/],
    ['millimetres for a turning joint', change((m) => (m.joints[0].unit = 'mm')), /does not fit/],
    ['a file over 256 kB', JSON.stringify(good) + ' '.repeat(257 * 1024), /larger than 256 kB/],
  ]
  for (const [what, text, why] of refused) {
    const c = T.validateMapping(text, 'unitree_g1', G1)
    check(!c.ok && why.test(c.message) && !c.message.includes('<img>'), `mapping file: ${what} is refused with its reason (${c.ok ? 'taken' : c.message})`)
  }

  // the browser's storage
  const box = (opts = {}) => {
    const data = new Map(opts.raw === undefined ? [] : [[T.MAPPING_STORAGE_KEY, opts.raw]])
    return {
      data,
      getItem: (k) => {
        if (opts.throwGet) throw new Error('blocked')
        return data.get(k) ?? null
      },
      setItem: (k, v) => {
        if (opts.throwSet) throw new Error('quota')
        data.set(k, v)
      },
    }
  }
  const st = box()
  check(T.loadMapping(st, 'unitree_g1', G1).mapping === null && T.saveMapping(st, good).ok && eq(T.loadMapping(st, 'unitree_g1', G1), { mapping: good, broken: false }), 'mapping storage: what was saved is loaded')
  check(T.loadMapping(st, 'other', G1).mapping === null, 'mapping storage: a mapping of another model is not given')
  check(T.loadMapping(st, 'unitree_g1', G1.slice(1)).mapping === null, 'mapping storage: a saved mapping that names a joint the model no longer has is not used')
  T.saveMapping(st, { ...good, modelId: 'other', topic: '/b' })
  T.saveMapping(st, { ...good, topic: '/c' })
  check(T.loadMapping(st, 'unitree_g1', G1).mapping.topic === '/c' && T.loadMapping(st, 'other', G1).mapping.topic === '/b', 'mapping storage: a model has one mapping, the newest, and the others keep theirs')
  check(T.deleteMapping(st, 'unitree_g1').ok && T.loadMapping(st, 'unitree_g1', G1).mapping === null && T.loadMapping(st, 'other', G1).mapping !== null, 'mapping storage: deleting one leaves the others')
  const many = box()
  for (let i = 0; i < 51; i++) T.saveMapping(many, { ...good, modelId: `m${i}` })
  check(T.loadMapping(many, 'm0', G1).mapping === null && T.loadMapping(many, 'm1', G1).mapping !== null && T.loadMapping(many, 'm50', G1).mapping !== null, 'mapping storage: past 50 models the one saved longest ago goes')
  for (const [what, raw] of [['not JSON', '{'], ['a list', '[]'], ['one bad mapping', JSON.stringify({ unitree_g1: good, x: { version: 9 } })], ['a mapping under the wrong name', JSON.stringify({ other: good })]]) {
    const b2 = box({ raw })
    const l = T.loadMapping(b2, 'unitree_g1', G1)
    const r = T.saveMapping(b2, good)
    const d = T.deleteMapping(b2, 'unitree_g1')
    check(l.mapping === null && l.broken && !r.ok && !d.ok && b2.data.get(T.MAPPING_STORAGE_KEY) === raw, `mapping storage: a stored value that is ${what} is said to be unreadable and never overwritten`)
  }
  check(!T.saveMapping(box({ throwSet: true }), good).ok && T.loadMapping(box({ throwGet: true }), 'unitree_g1', G1).broken, 'mapping storage: a browser that refuses is reported, not thrown')
  check(!T.saveMapping(box(), { ...good, joints: [L('a', 's'), L('b', 's')] }).ok, 'mapping storage: a bad mapping is not saved')
  check(T.modelKey('imported_my_arm_mb3k2x9q') === 'imported_my_arm' && T.modelKey('unitree_g1') === 'unitree_g1', 'layout storage: an imported model keeps its name when the same file is imported again')
  {
    const arm = [J('shoulder'), J('lift', { slides: true })]
    const key = (joints, id = 'imported_robot_mb3k2x9q') => T.mappingKey(id, joints)
    const mine = key(arm)
    check(/^imported_robot_[0-9a-f]{8}$/.test(mine) && key(arm.map((j) => ({ ...j, sdkMotorIndex: 7 })), 'imported_robot_zz9k2x00') === mine, `mapping storage: the same file imported again, or with other motor slots, has the same key (${mine})`)
    const others = [[...arm, J('wrist')], [arm[1], arm[0]], [arm[0], J('lift')], [J('shoulder2'), arm[1]], []]
    check(new Set([mine, ...others.map((o) => key(o))]).size === others.length + 1, 'mapping storage: a model of the same name with other joints has a key of its own')
    check(T.mappingKey('unitree_g1', G1) === 'unitree_g1' && T.mappingKey('unitree_g1', G1.slice(1)) === 'unitree_g1', 'mapping storage: a built-in robot goes by its id')
    const long = key(arm, `imported_${'r'.repeat(5000)}_mb3k2x9q`)
    const two = box()
    const first = { version: 1, modelId: mine, topic: '/a', joints: [L('shoulder', 's')] }
    T.saveMapping(two, first)
    T.saveMapping(two, { ...first, modelId: key(others[0]), topic: '/b' })
    check(T.loadMapping(two, mine, arm).mapping.topic === '/a' && T.loadMapping(two, key(others[0]), others[0]).mapping.topic === '/b', 'mapping storage: two models called "robot" keep their own mappings')
    check(T.saveMapping(two, { ...first, modelId: long }).ok && T.loadMapping(two, long, arm).mapping !== null, `mapping storage: a very long name still gives a key that can be stored (${long.length} characters)`)
  }

  // the pose the render loop applies
  const robot = (at) => {
    const r = { writes: 0, joints: {} }
    for (const [name, v] of Object.entries(at))
      r.joints[name] = {
        jointValue: [v],
        setJointValue(x) {
          r.writes++
          this.jointValue = [x]
        },
      }
    return r
  }
  const at = (r) => Object.fromEntries(Object.entries(r.joints).map(([n, j]) => [n, j.jointValue[0]]))
  const M = (o) => new Map(Object.entries(o))
  {
    let told = 0
    const off = T.subscribeTopicPose(() => told++)
    T.setTopicPose('p', '/t', M({ a: 1 }), 'live')
    const v1 = T.getTopicPose().version
    T.setTopicPose('p', '/t', M({ a: 1 }), 'live')
    check(T.getTopicPose().version === v1 && told === 1, 'topic pose: the same values again are not a new version')
    T.setTopicPose('p', '/t', M({ a: 1.1 }), 'live')
    check(T.getTopicPose().version > v1 && told === 2, 'topic pose: another value is')
    T.setTopicPose('p', '/t2', M({ a: 1.1 }), 'live')
    check(T.getTopicPose().topic === '/t2' && told === 3, 'topic pose: another topic is, with its own name')
    check(T.topicPoseNote('p') === 'From topic /t2' && T.topicPoseNote('q') === '', 'topic pose: the view names the topic, on its own robot only')
    const v3 = T.getTopicPose().version
    T.setTopicPose('p', '/t2', M({ a: 1.1 }), 'silent')
    check(told === 4 && T.topicPoseNote('p') === 'Last values from topic /t2', `topic pose: a topic that stopped sending is not said to be the source now (${T.topicPoseNote('p')})`)
    check(T.getTopicPose().version === v3, 'topic pose: falling silent is not a new version, so the render loop writes nothing')
    T.setTopicPose('p', '/t2', M({ a: 1.1 }), 'silent')
    check(told === 4, 'topic pose: silent twice is told once')
    T.setTopicPose('p', '/t2', M({}), 'waiting')
    check(T.topicPoseNote('p') === 'Waiting for topic /t2' && told === 5, 'topic pose: before the first message the view says it waits')
    T.stopTopicPose()
    T.stopTopicPose()
    check(T.getTopicPose() === null && T.topicPoseNote('p') === '' && told === 6, 'topic pose: stopping ends it, once')
    off()
  }
  {
    const r = robot({ a: 0.1, b: 0.2, c: 0.3 })
    const s = T.newPoseState()
    const smooth = new Map()
    const topic = { values: M({ a: 1, b: 2, zz: 9 }), version: 1 }
    const frame = (hand, tp, dataBack = false) => T.applyPose(s, r, hand, tp, dataBack, smooth)
    check(!frame(null, null) && r.writes === 0, 'render loop: with no pose nothing is written, and the data path keeps the joints')
    for (let i = 0; i < 100; i++) frame(null, topic)
    check(r.writes === 2 && eq(at(r), { a: 1, b: 2, c: 0.3 }), `render loop: 100 frames of one version write each joint once (${r.writes} writes for 2 joints)`)
    frame(null, { values: M({ a: 1.5, b: 2 }), version: 2 })
    check(at(r).a === 1.5 && smooth.get('a') === 1.5, 'render loop: a new version is applied')
    frame(null, { values: M({ b: 2 }), version: 3 })
    check(at(r).a === 0.1, 'render loop: a joint the topic no longer names goes back, instead of holding an old value')
    const hand = { values: M({ a: 7, b: 8, c: 9 }), version: 3 }
    check(frame(hand, { values: M({ a: 5, b: 5 }), version: 4 }) && eq(at(r), { a: 7, b: 8, c: 9 }), 'render loop: posing by hand wins when both are active, also with the same version number')
    const w = r.writes
    frame(hand, { values: M({ a: 6, b: 6 }), version: 5 })
    check(r.writes === w && at(r).a === 7, 'render loop: new topic values do not touch a robot posed by hand')
    frame(null, { values: M({ a: 6, b: 6 }), version: 5 })
    check(eq(at(r), { a: 6, b: 6, c: 0.3 }), 'render loop: when posing by hand stops the topic has the joints again')
    check(!frame(null, null) && eq(at(r), { a: 0.1, b: 0.2, c: 0.3 }), 'render loop: when the pose ends every joint is back where it was')
  }
  {
    const r = robot({ a: 0.1 })
    const s = T.newPoseState()
    const smooth = new Map()
    T.applyPose(s, r, null, { values: M({ a: 1 }), version: 1 }, true, smooth)
    const w = r.writes
    check(!T.applyPose(s, r, null, null, true, smooth) && r.writes === w && smooth.get('a') === 1, 'render loop: when live G1 data takes over, the joints are left to it, and it eases from the pose')
  }
  {
    // a gripper: urdf-loader moves finger `b` along with `a` (a mimic joint), at twice its value
    const gripper = () => {
      const r = robot({ a: 0.1, b: 0.2 })
      const own = r.joints.a.setJointValue
      r.joints.a.setJointValue = function (x) {
        own.call(this, x)
        r.joints.b.jointValue = [2 * x]
      }
      return r
    }
    const back = (what, ...frames) => {
      const r = gripper()
      const s = T.newPoseState()
      frames.forEach((values, i) => T.applyPose(s, r, null, { values: M(values), version: i + 1 }, false, new Map()))
      T.applyPose(s, r, null, null, false, new Map())
      check(eq(at(r), { a: 0.1, b: 0.2 }), `render loop: a joint that follows another goes back to its own place, not to where the other took it, ${what} (${JSON.stringify(at(r))})`)
    }
    back('when the topic has both', { a: 1, b: 2 })
    back('when the topic names it later', { a: 1 }, { a: 1, b: 2 })
    back('when it comes first in the topic', { b: 2, a: 1 })
  }
}

// --- a part of the page that cannot be loaded: why, what a reload does, and that no secret reaches the page's address ------------
{
  // that this bundle runs here at all shows that loadPart.ts pulls in nothing that opens a socket (telemetryStream, importedAssets)
  const page = (src) => `<!doctype html><html><head><script>var a = 1</script><script type="module" crossorigin src="${src}"></script></head><body><div id="root"></div></body></html>`
  const portal = '<!doctype html><html><body><form action="/login"></form></body></html>'
  for (const base of ['/assets/', '/ROCO/assets/', './assets/', 'assets/']) {
    check(T.readsAsUpdate(page(base + 'index-NEW_1-a.js'), 'index-Old.js'), `update: another entry file under ${base} is one`)
    check(!T.readsAsUpdate(page(base + 'index-Old.js'), 'index-Old.js'), `update: the same entry file under ${base} is not`)
  }
  for (const [what, html, entry] of [
    ['a login portal', portal, 'index-Old.js'],
    ['a page with an entry file but no root', page('/assets/index-New.js').replace('id="root"', 'id="app"'), 'index-Old.js'],
    ['an empty answer', '', 'index-Old.js'],
    ['the development page', page('/src/main.tsx'), 'main.tsx'],
    ['a page whose own entry file is not known', page('/assets/index-New.js'), ''],
  ]) check(!T.readsAsUpdate(html, entry), `update: not claimed for ${what}`)
  check(T.readsAsRoco(page('/assets/index-New.js')) && !T.readsAsRoco(portal) && !T.readsAsRoco(''), "ROCO's own page is told from a login portal and an empty answer")

  check(T.partText('updated') === 'ROCO was updated since this page was opened. Reload the page to use this part.', 'part text: updated')
  check(T.partText('unreachable', 'x') === 'This part of ROCO could not be loaded: its server could not be reached or returned an error. Check the connection, then reload the page.', 'part text: unreachable')
  check(T.partText('same', 'Failed to fetch') === 'This part of ROCO could not be loaded (Failed to fetch). Reload the page to try again.', 'part text: neither, with the reason')
  check(T.partText('same') === 'This part of ROCO could not be loaded. Reload the page to try again.', 'part text: neither, without a reason')

  check(T.workerFailure(new Event('error')) === 'missing' && T.workerFailure({ message: '' }) === 'missing', 'worker: an error without a message is a missing file')
  check(T.workerFailure({ message: 'Uncaught Error: x' }) === 'crashed', 'worker: an error with a message is a crash')

  // the plan for a reload. `page` is what the page was opened with, so `start` follows from it as telemetryStream.ts reads it
  const HOME = 'http://localhost:8780/'
  const DEFAULT = 'ws://localhost:8765'
  const live = (wsUrl) => ({ wsUrl, sample: false })
  const sample = (wsUrl) => ({ wsUrl, sample: true })
  const plan = (href, start, now) => T.reloadPlan(href, start, now)
  const kept = (r) => r.href === null && !r.reenter
  const param = (r, name) => (r.href === null ? undefined : new URL(r.href).searchParams.getAll(name).join())
  const at = (ws, rest = '') => `${HOME}?ws=${encodeURIComponent(ws)}${rest}`

  let r = plan(HOME, live(DEFAULT), live('ws://robot:9000'))
  check(param(r, 'ws') === 'ws://robot:9000' && !r.reenter, `reload: a plain typed address goes into the page's address (${r.href})`)
  r = plan(HOME, live(DEFAULT), live('wss://[fd00::1]:9000/'))
  check(param(r, 'ws') === 'wss://[fd00::1]:9000' && !r.reenter, `reload: so does an IPv6 one over wss (${r.href})`)
  r = plan(at('ws://a:1', '&demo=1&demo=1'), sample('ws://a:1'), live('ws://robot:9000'))
  check(param(r, 'ws') === 'ws://robot:9000' && param(r, 'demo') === '', `reload: it replaces another ws= and takes demo out (${r.href})`)
  r = plan(`${HOME}?monitor=1&model=a%2Fb&ws=x&ws=y#here`, live(DEFAULT), live('ws://robot:9000'))
  check(param(r, 'monitor') === '1' && param(r, 'model') === 'a/b' && param(r, 'ws') === 'ws://robot:9000' && r.href.endsWith('#here'), `reload: the other parameters and the # stay (${r.href})`)

  for (const own of ['ws://a:1', 'ws://localhost:8765/?token=SECRET']) check(kept(plan(at(own), live(own), live(own))), `reload: the address the page was opened with stays as it is (${own})`)
  check(kept(plan(HOME, live(DEFAULT), live(DEFAULT))) && kept(plan(at('nonsense'), live(DEFAULT), live(DEFAULT))), 'reload: the default address, with no ws= or a wrong one, changes nothing')
  check(kept(plan(HOME, sample(DEFAULT), sample(DEFAULT))) && kept(plan(`${HOME}?demo=1`, sample(DEFAULT), sample('ws://robot/?token=SECRET'))), 'reload: a page opened on the sample and still on it changes nothing')
  r = plan(`${HOME}?demo=1`, sample(DEFAULT), live(DEFAULT))
  check(param(r, 'ws') === DEFAULT && param(r, 'demo') === '' && !r.reenter, `reload: the default address after leaving the sample is put in (${r.href})`)
  r = plan(`${HOME}?monitor=1`, live(DEFAULT), sample('ws://robot/?token=SECRET'))
  check(param(r, 'demo') === '1' && param(r, 'ws') === '' && param(r, 'monitor') === '1' && !r.reenter && !r.href.includes('SECRET'), `reload: the sample started with its button adds demo=1 and no address (${r.href})`)

  for (const typed of [
    'ws://robot:9000/?token=SECRET',
    'ws://robot:9000?SECRET',
    'ws://user:SECRET@robot:9000',
    'ws://SECRET@robot:9000',
    'ws://:SECRET@robot:9000',
    'ws://robot:9000/SECRET',
    'ws://robot:9000/#SECRET',
    'ws://robot:99999/?token=SECRET',
    'http://robot:9000/?token=SECRET',
    'SECRET',
    '',
  ]) {
    for (const [href, start] of [
      [HOME, live(DEFAULT)],
      [`${HOME}?demo=1`, sample(DEFAULT)],
      [at('ws://a:1'), live('ws://a:1')],
    ]) {
      const got = plan(href, start, live(typed))
      check(got.href === null && got.reenter && !JSON.stringify(got).includes('SECRET'), `reload: "${typed}" typed on ${href} never reaches the page's address and has to be typed again (${JSON.stringify(got)})`)
    }
  }

  // the sentences: each alone, all, none; the last one is always there, one way or the other
  const none = { reenter: false, importedRobot: false, sound: false, inWorkbench: false, live: true }
  const KEPT = 'Marks and guided-check ticks are kept.'
  const EACH = {
    reenter: 'Enter the bridge address again in Settings after the reload. Until then this page may show another robot or the sample.',
    importedRobot: 'Import your robot again after the reload.',
    sound: 'Alert sound may need a click on the page after the reload.',
    inWorkbench: 'An open recording has to be opened again after the reload.',
  }
  check(same(T.reloadNotes(none), [KEPT]), 'reload text: nothing is lost on a live robot but what is named')
  for (const [k, text] of Object.entries(EACH)) check(same(T.reloadNotes({ ...none, [k]: true }), [text, KEPT]), `reload text: ${k} alone adds its own sentence`)
  check(same(T.reloadNotes({ reenter: true, importedRobot: true, sound: true, inWorkbench: true, live: false }), [...Object.values(EACH), 'Marks and guided-check ticks made here are lost.']), 'reload text: all of them, on a replay')

  // asking the page's server, with the browser's own names faked; the page was opened with a token in its address
  const had = Object.fromEntries(['fetch', 'location', 'document'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  const fake = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true })
  const asked = []
  const serves = (status, html) => fake('fetch', async (u, o) => (asked.push([String(u), o]), new Response(html, { status })))
  const consoleError = console.error
  try {
    fake('location', new URL('http://user:SECRET@localhost:8780/ROCO/?ws=ws%3A%2F%2Fa%2F%3Ftoken%3DSECRET#SECRET'))
    fake('document', { querySelector: () => ({ getAttribute: () => '/ROCO/assets/index-Old.js' }) })
    const refused = () => fake('fetch', async () => Promise.reject(new TypeError('Failed to fetch')))
    const loadError = async () => {
      console.error = () => {}
      try {
        return await T.loadPart(() => Promise.reject(new Error('gone'))).then(() => null, (e) => e)
      } finally {
        console.error = consoleError
      }
    }
    for (const [what, set, answers, why] of [
      ['a newer ROCO', () => serves(200, page('/ROCO/assets/index-New.js')), true, 'updated'],
      ['the same ROCO', () => serves(200, page('/ROCO/assets/index-Old.js')), true, 'same'],
      ['a login portal', () => serves(200, portal), false, 'same'],
      ["an error with ROCO's page", () => serves(500, page('/ROCO/assets/index-New.js')), false, 'unreachable'],
      ['nothing (refused)', refused, false, 'unreachable'],
    ]) {
      set()
      check((await T.serverAnswers()) === answers, `server: ${what} ${answers ? 'allows' : 'does not allow'} a reload`)
      check((await T.whyNotLoaded()) === why, `server: ${what} reads as "${why}"`)
      const e = await loadError()
      check(e instanceof T.PartLoadError && e.message === T.partText(why, 'gone') && e.cause?.message === 'gone', `server: ${what}: a part that fails says so and keeps the cause (${e?.message})`)
    }
    check(asked.length === 12 && asked.every(([u, o]) => u === 'http://localhost:8780/ROCO/' && o.cache === 'no-store' && o.signal instanceof AbortSignal), `server: it is asked for the page alone, with no query, login or #, not from the cache, with a time limit (${asked.length}, ${asked[0]?.[0]})`)
    // the message left the screen while the server was being asked, before its answer
    const c = new AbortController()
    let reply
    fake('fetch', () => new Promise((yes) => (reply = yes)))
    const answer = T.serverAnswers(c.signal)
    c.abort()
    reply(new Response(page('/assets/index-Old.js')))
    check((await answer) === false, 'server: a question that was cancelled allows no reload, whatever the answer')
    // the build is made for Chrome 111, Firefox 114 and Safari 16.4, which have no AbortSignal.any
    const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
    delete AbortSignal.any
    try {
      serves(200, page('/assets/index-Old.js'))
      check(AbortSignal.any === undefined && (await T.serverAnswers(new AbortController().signal)) === true, 'server: a browser without AbortSignal.any reloads too')
      check((await T.whyNotLoaded()) === 'same', 'server: and it reads the reason')
    } finally {
      if (any) Object.defineProperty(AbortSignal, 'any', any)
    }
    check((await T.loadPart(async () => 7)) === 7, 'a part that loads is handed on as it is')
  } finally {
    console.error = consoleError
    for (const [k, d] of Object.entries(had)) {
      if (d) Object.defineProperty(globalThis, k, d)
      else delete globalThis[k]
    }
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
