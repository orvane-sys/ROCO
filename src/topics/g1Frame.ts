// The G1 frame (Unitree's LowState_, 2092 bytes, subscription id 0 of docs/protocol-v2.md) as a topic of the workbench. It has no message
// definition, so its fields are listed here, and `decodeLowState`, which the G1 monitor uses too, reads the bytes.
import { G1_29DOF_PROFILE, getProfileIdByModeMachine, getRobotProfile, type RobotProfile } from '../config/robotRegistry'
import type { JointDefinition, RobotTelemetry } from '../types/telemetry'
import { LOW_STATE_BYTE_LENGTH, MOTOR_COUNT, OFFSET_MODE_MACHINE, decodeLowState } from '../utils/unitreeBinaryCodec'
import { DecodeError, type ChannelInfo } from './types.ts'

/** The encoding of the G1 frame's channel. Its `schema` is the names of the joints, one per line. */
export const G1_ENCODING = 'roco-g1'

/** The G1 frame's channel, before a frame has said which robot it is from. Its name has a space, which no ROS topic can have. */
export const G1_CHANNEL: ChannelInfo = { id: 0, topic: 'G1 frame', type: 'Unitree LowState_', schema: '', schemaEncoding: G1_ENCODING, encoding: G1_ENCODING }

/** Every motor slot of the frame under its number, for a robot type this page does not know. */
const MOTORS: RobotProfile = {
  ...G1_29DOF_PROFILE,
  joints: Array.from({ length: MOTOR_COUNT }, (_, i): JointDefinition => ({ id: `motor_${i}`, name: `Motor ${i}`, group: '', limitMin: 0, limitMax: 0, maxEffort: 0, defaultPos: 0, sdkMotorIndex: i })),
}

/** The robot type in a frame of the right length. */
export const g1ModeMachine = (frame: Uint8Array): number => frame[OFFSET_MODE_MACHINE]
export const g1TypeKnown = (modeMachine: number): boolean => getProfileIdByModeMachine(modeMachine) !== null

function profileOf(modeMachine: number): RobotProfile {
  const id = getProfileIdByModeMachine(modeMachine)
  return id === null ? MOTORS : getRobotProfile(id)
}

/** The channel to list for frames of this robot type. */
export const g1Channel = (modeMachine: number): ChannelInfo => ({ ...G1_CHANNEL, schema: profileOf(modeMachine).joints.map((j) => j.id).join('\n') })

/** The numeric fields of a G1 frame, as paths into what `decodeG1Frame` returns. */
export function g1Fields(channel: Pick<ChannelInfo, 'schema'>): { path: string; fieldType: string }[] {
  const all = (type: string, paths: string[]) => paths.map((path) => ({ path, fieldType: type }))
  return [
    ...all('uint32', ['tick']),
    ...all('uint8', ['mode_machine']),
    ...all('float32', [0, 1, 2, 3].map((i) => `imu.quaternion[${i}]`)),
    ...all('float32', ['gyroscope', 'accelerometer'].flatMap((k) => [0, 1, 2].map((i) => `imu.${k}[${i}]`))),
    ...all('int16', ['imu.temperature']),
    ...all('float32', ['x', 'y', 'z', 'roll', 'pitch', 'yaw'].map((k) => `base.${k}`)),
    ...channel.schema.split('\n').flatMap((joint) => (joint ? [...all('float32', ['q', 'dq', 'tau_est'].map((k) => `joints.${joint}.${k}`)), ...all('int16', [`joints.${joint}.temperature`])] : [])),
  ]
}

/** Reads one G1 frame. The joints have names, because the frame has 35 motors and a list over 32 long is folded and cannot be plotted. */
export function decodeG1Frame(bytes: Uint8Array): Record<string, unknown> {
  if (bytes.byteLength !== LOW_STATE_BYTE_LENGTH) throw new DecodeError('truncated', 'The G1 frame does not have the length this page reads.')
  const buffer = (bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer) as ArrayBuffer
  // no position until the frame gives one: decodeLowState would otherwise put the robot's nominal height there
  const basePose = { x: NaN, y: NaN, z: NaN, roll: 0, pitch: 0, yaw: 0 }
  const s = { joints: [], basePose } as unknown as RobotTelemetry
  if (!decodeLowState(buffer, s, true, profileOf(g1ModeMachine(bytes)))) throw new DecodeError('invalid', 'The G1 frame is damaged: its checksum is wrong.')
  const position = Number.isNaN(basePose.x) ? { x: null, y: null, z: null } : {}
  return {
    tick: s.tick,
    mode_machine: s.modeMachine,
    imu: s.imu,
    base: { ...basePose, ...position },
    joints: Object.fromEntries(s.joints.map((j) => [j.id, { q: j.position, dq: j.velocity, tau_est: j.torque, temperature: j.temperature }])),
  }
}
