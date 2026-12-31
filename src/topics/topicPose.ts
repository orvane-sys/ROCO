// The pose a topic gives the 3D model, through the mapping the user chose. Only the view changes: nothing here reaches a bridge or a
// robot. Posing by hand (utils/manualPose.ts) wins over it. The render loop reads it once a frame and applies it only when it changed.

/** live: the values are new. late: they come, but old, over a link that is too slow. silent: the topic stopped sending, these are its last ones. waiting: it has sent nothing yet. */
export type TopicState = 'live' | 'late' | 'silent' | 'waiting'

export interface TopicPose {
  profileId: string
  /** The topic the values come from; the 3D view names it. */
  topic: string
  /** Radians or metres, by the URDF joint name. */
  values: ReadonlyMap<string, number>
  state: TopicState
  /** Goes up on every change of the values, so the render loop applies the pose only when it changed. */
  version: number
}

let pose: TopicPose | null = null
let version = 0
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

const same = (a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean => {
  if (a.size !== b.size) return false
  for (const [k, v] of a) if (b.get(k) !== v) return false
  return true
}

/** Shows these joint values on the model `profileId`. The same values again change nothing, so a still robot costs the render loop nothing. */
export function setTopicPose(profileId: string, topic: string, values: ReadonlyMap<string, number>, state: TopicState): void {
  if (pose && pose.profileId === profileId && pose.topic === topic && same(pose.values, values)) {
    if (pose.state === state) return
    pose = { ...pose, state }
  } else pose = { profileId, topic, values: new Map(values), state, version: ++version }
  emit()
}

export function stopTopicPose(): void {
  if (!pose) return
  pose = null
  emit()
}

export function getTopicPose(): TopicPose | null {
  return pose
}

/** What the 3D view says while a topic holds the joints of `profileId`, or '' when none does. Old values are not said to come from the topic now. */
export function topicPoseNote(profileId: string): string {
  if (pose?.profileId !== profileId) return ''
  if (pose.state === 'waiting') return `Waiting for topic ${pose.topic}`
  return `${pose.state === 'silent' ? 'Last values from topic' : pose.state === 'late' ? 'Late values from topic' : 'From topic'} ${pose.topic}`
}

export function subscribeTopicPose(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The part of a loaded robot (urdf-loader) a pose needs. */
export interface PosableRobot {
  joints: Record<string, { jointValue: ArrayLike<number>; setJointValue(value: number): unknown } | undefined>
}

/** What the render loop has applied: whose pose, which version of it, the joints it holds, and the values all joints had before it. */
export interface PoseState {
  by: 'hand' | 'topic' | null
  version: number
  held: Set<string>
  rest: Map<string, number>
}

export const newPoseState = (): PoseState => ({ by: null, version: 0, held: new Set(), rest: new Map() })

type Values = { values: ReadonlyMap<string, number>; version: number } | null

/**
 * One frame of a held pose: the hand's if there is one, else the topic's. The joints are written only when the pose changed. A joint
 * the pose no longer names goes back to the value it had before, and so do all of them when the pose ends, unless live G1 data
 * (`dataBack`) takes the joints over. `smoothed` is where that data path starts from, so it eases back from the pose.
 * Returns true while a pose is held: the caller then leaves the joints alone.
 */
export function applyPose(state: PoseState, robot: PosableRobot, hand: Values, topic: Values, dataBack: boolean, smoothed: Map<string, number>): boolean {
  const by = hand ? 'hand' : topic ? 'topic' : null
  const now = hand ?? topic
  // each kind counts its own versions, so a change of kind always applies
  if (by === state.by && (now === null || now.version === state.version)) return now !== null
  const put = (name: string, v: number) => {
    robot.joints[name]?.setJointValue(v)
    smoothed.set(name, v)
  }
  // all joints are read before any is written: writing one also moves the joints that mimic it
  if (state.by === null) for (const [name, joint] of Object.entries(robot.joints)) state.rest.set(name, joint?.jointValue[0] ?? 0)
  for (const name of state.held) {
    if (now?.values.has(name)) continue
    if (now !== null || !dataBack) put(name, state.rest.get(name) ?? 0)
    state.held.delete(name)
  }
  now?.values.forEach((v, name) => {
    state.held.add(name)
    put(name, v)
  })
  state.by = by
  state.version = now?.version ?? 0
  return now !== null
}
