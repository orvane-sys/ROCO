// Posing a robot by hand in the 3D view. Only the view changes: nothing here reaches the bridge socket or the robot.
// Posing is offered only while no live robot feed is on (poseAllowed); the 3D view stops it when one starts.
import type { ConnectionStatus } from '../types/telemetry'
import type { MonitorSource } from '../types/monitor'

export type PoseJointKind = 'revolute' | 'continuous' | 'prismatic'

/** One joint the user can move: its range in radians (revolute, continuous) or metres (prismatic). */
export interface PoseJoint {
  name: string
  kind: PoseJointKind
  lower: number
  upper: number
}

export interface ManualPose {
  profileId: string
  joints: readonly PoseJoint[]
  values: ReadonlyMap<string, number>
  /** Goes up on every change, so the render loop applies the pose only when it changed. */
  version: number
}

/** A continuous joint has no limits; its slider covers one turn. */
const TURN = Math.PI

/**
 * The half-span, in metres, the MJCF and SDF converters write for a slide with no range in the file (a turn gets ±π). Posing
 * and the position bar treat it as no range. It lives here, not in the converters, because those load only on import and this
 * module is part of the first load.
 */
export const UNLIMITED_SLIDE_M = 1000

/**
 * Lets the view show what the data says. urdf-loader 0.13.1 clamps setJointValue to the URDF limits unless ignoreLimits is
 * set (URDFClasses.js 292–295 revolute, 323–326 prismatic; a joint with no <limit> has 0/0, so it never moves). Mimic joints
 * are in robot.joints too. Posing keeps its own clamp (startPose, setPoseJoint). Call once per load: copy() resets the flag,
 * and every load goes through the same onLoad.
 */
export function freeViewJoints(robot: { joints: Record<string, { ignoreLimits: boolean }> }): void {
  for (const j of Object.values(robot.joints)) j.ignoreLimits = true
}

let pose: ManualPose | null = null
let version = 0
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
const clamp = (j: PoseJoint, v: number) => Math.min(j.upper, Math.max(j.lower, v))

/** A sliding joint shorter than this (2 mm) is not posed: its 1 mm keyboard steps would jump from end to end. */
const MIN_SLIDE_SPAN_M = 0.002

type LoadedJoint = { jointType: string; limit: { lower: number; upper: number }; type?: string }

/**
 * Why a revolute or sliding joint cannot be posed: no finite range in the file (urdf-loader gives 0/0 for a missing <limit>), the
 * converters' ±UNLIMITED_SLIDE_M slide (no range in the source), or a slide under 2 mm. '' when it can.
 */
function rangeProblem(j: LoadedJoint): '' | 'no limits' | 'range under 2 mm' {
  const { lower, upper } = j.limit
  if (!(Number.isFinite(lower) && Number.isFinite(upper) && upper > lower)) return 'no limits'
  if (j.jointType === 'prismatic' && upper - lower >= 2 * UNLIMITED_SLIDE_M) return 'no limits'
  if (j.jointType === 'prismatic' && upper - lower < MIN_SLIDE_SPAN_M) return 'range under 2 mm'
  return ''
}

/** The joints of a loaded robot that can be posed: one-axis joints with a range, mimic joints left out (they follow their joint). */
export function posableJoints(joints: Record<string, LoadedJoint>): PoseJoint[] {
  const out: PoseJoint[] = []
  for (const [name, j] of Object.entries(joints)) {
    if (j.type === 'URDFMimicJoint') continue
    if (j.jointType === 'continuous') out.push({ name, kind: 'continuous', lower: -TURN, upper: TURN })
    else if ((j.jointType === 'revolute' || j.jointType === 'prismatic') && rangeProblem(j) === '')
      out.push({ name, kind: j.jointType, lower: j.limit.lower, upper: j.limit.upper })
  }
  return out
}

/** The revolute and sliding joints posableJoints leaves out for their range, so the page can say why they have no slider. */
export function unposableJoints(joints: Record<string, LoadedJoint>): string[] {
  const out: string[] = []
  for (const [name, j] of Object.entries(joints)) {
    if (j.type === 'URDFMimicJoint' || (j.jointType !== 'revolute' && j.jointType !== 'prismatic')) continue
    const why = rangeProblem(j)
    if (why === 'range under 2 mm') out.push(`${name} (range under 2 mm)`)
    else if (why) out.push(name)
  }
  return out
}

/** The note for the joints unposableJoints lists: at most 5 names, then how many more. '' when there are none. */
export function unposableNote(names: readonly string[]): string {
  if (names.length === 0) return ''
  const more = names.length > 5 ? `, +${names.length - 5} more` : ''
  return `Not posable (no limits in file): ${names.slice(0, 5).join(', ')}${more}`
}

/** Starts posing from the given values (the view's current angles); a value outside a joint's range is brought inside it. */
export function startPose(profileId: string, joints: readonly PoseJoint[], values: ReadonlyMap<string, number>): void {
  const v = new Map<string, number>()
  for (const j of joints) v.set(j.name, clamp(j, values.get(j.name) ?? 0))
  pose = { profileId, joints, values: v, version: ++version }
  emit()
}

export function setPoseJoint(name: string, value: number): void {
  const j = pose?.joints.find((x) => x.name === name)
  if (!pose || !j || !Number.isFinite(value)) return
  pose = { ...pose, values: new Map(pose.values).set(name, clamp(j, value)), version: ++version }
  emit()
}

/** Every joint back to zero, or to the end of its range nearest zero. */
export function resetPose(): void {
  if (!pose) return
  pose = { ...pose, values: new Map(pose.joints.map((j) => [j.name, clamp(j, 0)])), version: ++version }
  emit()
}

export function stopPose(): void {
  if (!pose) return
  pose = null
  emit()
}

export function getPose(): ManualPose | null {
  return pose
}

export function subscribePose(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Posing is allowed only while no live robot feed is on: no bridge (disconnected, connecting), the sample recording, or a
 * bridge replaying a recording. A connected bridge that is not replaying (live sim or robot data, or one that has not said yet)
 * is live, so posing is not allowed.
 */
export function poseAllowed({ status, source, sample }: { status: ConnectionStatus; source: MonitorSource | null; sample: boolean }): boolean {
  if (sample) return true
  if (status === 'DISCONNECTED' || status === 'CONNECTING') return true
  return source === 'replay'
}
