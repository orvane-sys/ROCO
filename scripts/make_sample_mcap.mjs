// Makes the small recording the page offers in the topic workbench: node scripts/make_sample_mcap.mjs [out.mcap]
// Everything in it is computed here (sine waves on the G1's joint names). Nothing comes from a robot or a simulator.
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { McapWriter } from '@mcap/core'
import { JOINT_SCHEMA, fixtures } from './lib-topics-ui.mjs'

const out = process.argv[2] ?? fileURLToPath(new URL('../public/demo/workbench-sample.mcap', import.meta.url))
const SECONDS = 20
const HZ = 25
const START_S = 1767225600 // 2026-01-01 00:00:00 UTC
const { T } = await fixtures()

const header = JOINT_SCHEMA.slice(JOINT_SCHEMA.indexOf('='))
const sep = header.slice(0, header.indexOf('MSG:'))
const IMU = `std_msgs/Header header
geometry_msgs/Quaternion orientation
float64[9] orientation_covariance
geometry_msgs/Vector3 angular_velocity
float64[9] angular_velocity_covariance
geometry_msgs/Vector3 linear_acceleration
float64[9] linear_acceleration_covariance
${sep}MSG: geometry_msgs/Quaternion
float64 x 0
float64 y 0
float64 z 0
float64 w 1
${sep}MSG: geometry_msgs/Vector3
float64 x
float64 y
float64 z
${header}`

const TAU = 2 * Math.PI
const wave = (t, period, from, to) => from + ((to - from) * (1 - Math.cos((TAU * t) / period))) / 2
// joint: its angle in radians at t. All 29 joints are in the file. 9 move (a slow knee bend, a turn of the waist, a wave with the right arm),
// 2 are held at a fixed angle (the left shoulder roll and elbow) and the other 18 stay at 0. check-layout, section 18.2, holds the file to this.
const bend = (t) => wave(t, 5, 0, 0.6)
const motion = {
  left_hip_pitch_joint: (t) => -bend(t) / 2, right_hip_pitch_joint: (t) => -bend(t) / 2,
  left_knee_joint: bend, right_knee_joint: bend,
  left_ankle_pitch_joint: (t) => -bend(t) / 2, right_ankle_pitch_joint: (t) => -bend(t) / 2,
  waist_yaw_joint: (t) => 0.4 * Math.sin((TAU * t) / 10),
  left_shoulder_roll_joint: () => 0.2, left_elbow_joint: () => 0.6,
  right_shoulder_roll_joint: (t) => -wave(t, 20, 0.2, 1.9),
  right_elbow_joint: (t) => 0.4 + 0.5 * Math.sin((TAU * t) / 1.25),
}
// steps of 1/4096: finer than anyone sees, and the file packs to a third
const round = (x) => Math.round(x * 4096) / 4096
const speed = (f, t) => (f(t + 1e-4) - f(t - 1e-4)) / 2e-4

const parts = []
let at = 0n
const w = new McapWriter({
  writable: { position: () => at, write: async (b) => { parts.push(Buffer.from(b)); at += BigInt(b.length) } },
  chunkSize: 262144,
  compressChunk: (chunk) => ({ compression: 'zstd', compressedData: zstdCompressSync(chunk) }),
})
await w.start({ profile: 'ros2', library: 'ROCO sample (computed)' })
const channel = async (topic, name, schema) =>
  w.registerChannel({ topic, schemaId: await w.registerSchema({ name, encoding: 'ros2msg', data: new TextEncoder().encode(schema) }), messageEncoding: 'cdr', metadata: new Map() })
const joints = await channel('/joint_states', 'sensor_msgs/msg/JointState', JOINT_SCHEMA)
const imu = await channel('/imu/data', 'sensor_msgs/msg/Imu', IMU)

const name = T.G1_29DOF_PROFILE.joints.map((j) => j.id)
const none = new Float64Array(9)
for (let i = 0; i <= SECONDS * HZ; i++) {
  const t = i / HZ
  const logTime = BigInt(START_S) * 1000000000n + BigInt(Math.round(t * 1e9))
  const stamp = { sec: START_S + Math.floor(t), nanosec: Math.round((t % 1) * 1e9) }
  const add = (channelId, data) => w.addMessage({ channelId, sequence: i, logTime, publishTime: logTime, data })
  const position = name.map((n) => round(motion[n]?.(t) ?? 0))
  const velocity = name.map((n) => (motion[n] ? round(speed(motion[n], t)) : 0))
  await add(joints, T.encode(JOINT_SCHEMA, { header: { stamp, frame_id: '' }, name, position, velocity, effort: [] }))
  const sway = (s) => 0.03 * Math.sin((TAU * s) / 5)
  await add(imu, T.encode(IMU, {
    header: { stamp, frame_id: 'imu_link' },
    orientation: { x: round(Math.sin(sway(t) / 2)), y: 0, z: 0, w: round(Math.cos(sway(t) / 2)) },
    orientation_covariance: none,
    angular_velocity: { x: round(speed(sway, t)), y: 0, z: 0 },
    angular_velocity_covariance: none,
    linear_acceleration: { x: 0, y: round(9.81 * Math.sin(sway(t))), z: round(9.81 * Math.cos(sway(t))) },
    linear_acceleration_covariance: none,
  }))
}
await w.end()
writeFileSync(out, Buffer.concat(parts))
console.log(`${out}: ${Math.round(Number(at) / 1000)} kB, ${2 * (SECONDS * HZ + 1)} messages, ${SECONDS} s`)
