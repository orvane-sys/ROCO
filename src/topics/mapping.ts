// Which joint of a topic moves which joint of the 3D model: the suggestion, its coverage, the order audit, and the mapping the user
// keeps (in this browser, per model, or as a JSON file). Nothing here is sent anywhere, and nothing can command a robot.
//
// An imported file is untrusted: it is checked in full before any of it is used, and the messages never repeat what the file said.
import { motorKey, motorOrderNote, type MotorMatch } from '../utils/motorMatch'
import { LAYOUT_LIMITS, byteLength, goodText, hasKeys, isObject, type LayoutStorage } from './layouts'

export const MAPPING_STORAGE_KEY = 'roco.mapping.v1'

export const MAPPING_LIMITS = {
  /** Bytes of an imported file. */
  fileBytes: 256 * 1024,
  /** Joints of one mapping, and joints read from one topic. */
  joints: 512,
  /** The largest offset, in radians or metres. */
  offset: 1000,
  /** Models a mapping is kept for; the one saved longest ago goes first. */
  models: 50,
} as const

export type Unit = 'rad' | 'deg' | 'm' | 'mm'

/** One joint of the model and the topic joint that moves it: value = sign × (topic value in `unit`) + offset (rad or m). */
export interface JointLink {
  joint: string
  source: string
  sign: 1 | -1
  offset: number
  unit: Unit
}

export interface Mapping {
  version: 1
  modelId: string
  topic: string
  joints: JointLink[]
}

/** What a mapping needs to know of a model's joint (a `JointDefinition` has it). */
export interface ModelJoint {
  id: string
  sdkMotorIndex?: number
  /** The joint slides (metres) rather than turns (radians). */
  slides?: boolean
}

/** The newest joint values of a topic. A joint whose position is not known (yet) has NaN. */
export interface JointSample {
  names: readonly string[]
  positions: ArrayLike<number>
}

const FACTOR: Record<Unit, number> = { rad: 1, deg: Math.PI / 180, m: 1, mm: 1 / 1000 }

/** The units a joint can be sent in, its own unit first. */
export const unitsOf = (joint: ModelJoint): readonly Unit[] => (joint.slides ? ['m', 'mm'] : ['rad', 'deg'])

// --- the topic's joints ---------------------------------------------------------------------------------------------------------

/** jointstate, lowstate: moves joints. tf: names frames. base: says where the whole robot is, which the 3D view does not take from a topic yet. */
export type SourceKind = 'jointstate' | 'lowstate' | 'tf' | 'base'

const KINDS: Record<string, SourceKind> = {
  'sensor_msgs/msg/JointState': 'jointstate',
  'sensor_msgs/JointState': 'jointstate',
  'unitree_hg/msg/LowState': 'lowstate',
  'unitree_go/msg/LowState': 'lowstate',
  'tf2_msgs/msg/TFMessage': 'tf',
  'nav_msgs/msg/Odometry': 'base',
  'sensor_msgs/msg/Imu': 'base',
}

export const sourceKind = (type: string): SourceKind | null => (Object.prototype.hasOwnProperty.call(KINDS, type) ? KINDS[type] : null)

const isList = (v: unknown): v is ArrayLike<unknown> => Array.isArray(v) || (ArrayBuffer.isView(v) && !(v instanceof DataView))
const numberOr = (v: unknown): number => (typeof v === 'number' ? v : NaN)

/** The joints one decoded message names, with their positions. Null for a type that names none. A name given twice counts once, the first time. */
export function readJoints(type: string, message: Record<string, unknown>): { names: string[]; positions: number[] } | null {
  const names: string[] = []
  const positions: number[] = []
  const seen = new Set<string>()
  const add = (name: unknown, position: number) => {
    if (typeof name !== 'string' || name === '' || seen.has(name) || names.length >= MAPPING_LIMITS.joints) return
    seen.add(name)
    names.push(name)
    positions.push(position)
  }
  const kind = sourceKind(type)
  if (kind === 'jointstate') {
    if (!isList(message.name)) return null
    const at = isList(message.position) ? message.position : []
    for (let i = 0; i < message.name.length; i++) add(message.name[i], numberOr(at[i]))
  } else if (kind === 'lowstate') {
    if (!isList(message.motor_state)) return null
    for (let i = 0; i < message.motor_state.length; i++) {
      const m = message.motor_state[i]
      add(`motor_state[${i}]`, isObject(m) ? numberOr(m.q) : NaN)
    }
  } else if (kind === 'tf') {
    if (!isList(message.transforms)) return null
    for (let i = 0; i < message.transforms.length; i++) {
      const t = message.transforms[i]
      if (isObject(t)) add(t.child_frame_id, NaN)
    }
  } else return null
  return { names, positions }
}

// --- the suggestion ---------------------------------------------------------------------------------------------------------------

const afterPrefix = (name: string): string => name.slice(name.lastIndexOf('/') + 1)

/** Each strategy turns a name into the key two names must share. The stricter ones get to choose first. */
const STRATEGIES: readonly ((name: string) => string)[] = [(n) => n, motorKey, (n) => motorKey(afterPrefix(n))]

/** Pairs each target with the name that means it. A name goes to one target and a target takes one name; the first of each wins. */
export function matchNames(names: readonly string[], targets: readonly string[]): Map<string, string> {
  const out = new Map<string, string>()
  const used = new Set<string>()
  for (const key of STRATEGIES) {
    const byKey = new Map<string, string>()
    for (const n of names) {
      const k = used.has(n) ? '' : key(n)
      if (k && !byKey.has(k)) byKey.set(k, n)
    }
    for (const t of targets) {
      const n = out.has(t) ? undefined : byKey.get(key(t))
      if (n === undefined || used.has(n)) continue
      used.add(n)
      out.set(t, n)
    }
  }
  return out
}

const link = (joint: ModelJoint, source: string): JointLink => ({ joint: joint.id, source, sign: 1, offset: 0, unit: unitsOf(joint)[0] })

/** The mapping by name: the exact name, then the name without case, punctuation and `_joint`, then also without a `prefix/`. */
export function suggestJointStateMapping(names: readonly string[], joints: readonly ModelJoint[]): JointLink[] {
  const pairs = matchNames(names, joints.map((j) => j.id))
  return joints.flatMap((j) => {
    const source = pairs.get(j.id)
    return source === undefined ? [] : [link(j, source)]
  })
}

/** The mapping by motor number, for a LowState, which has no joint names: each joint reads the motor its profile gives it. */
export function suggestLowStateMapping(names: readonly string[], joints: readonly ModelJoint[]): JointLink[] {
  const used = new Set<number>()
  return joints.flatMap((j) => {
    const i = j.sdkMotorIndex ?? -1
    if (i < 0 || i >= names.length || used.has(i)) return []
    used.add(i)
    return [link(j, names[i])]
  })
}

export const suggestMapping = (kind: SourceKind, names: readonly string[], joints: readonly ModelJoint[]): JointLink[] =>
  kind === 'jointstate' ? suggestJointStateMapping(names, joints) : kind === 'lowstate' ? suggestLowStateMapping(names, joints) : []

/**
 * How the joints of an imported model were tied to the motors of a LowState, which has no joint names; `warn` when that needs a look.
 * Null for a robot with a fixed motor order. `links` are the ones on the screen: saved ones can be older than the bridge's motor names.
 */
export function motorNote(order: 'fixed' | 'fileOrder' | undefined, match: MotorMatch | undefined, links: readonly JointLink[], suggestion: readonly JointLink[]): { text: string; warn: boolean } | null {
  if (order !== 'fileOrder') return null
  if (match?.source !== 'bridge') return { text: 'Motor order not checked: LowState has no joint names, so the joints are matched by their place in the model’s file (first joint = motor 0).', warn: true }
  const named = new Map(suggestion.map((l) => [l.joint, l.source]))
  if (links.some((l) => named.get(l.joint) !== l.source)) return { text: 'Not every joint reads the motor the bridge names for it. “Suggest again” matches them by name.', warn: true }
  return { text: motorOrderNote(order, match) ?? '', warn: match.unmatchedJoints.length > 0 }
}

// --- changing one joint by hand -------------------------------------------------------------------------------------------------------

/**
 * Lets the topic joint `source` move `joint` (null: none does). A topic joint moves one joint only, so it is taken from the joint that
 * had it; `takenFrom` names that one. A joint that had a link keeps its sign, offset and unit.
 */
export function relink(links: readonly JointLink[], joint: ModelJoint, source: string | null): { links: JointLink[]; takenFrom: string | null } {
  const before = links.find((l) => l.joint === joint.id)
  const other = source === null ? undefined : links.find((l) => l.source === source && l.joint !== joint.id)
  const kept = links.filter((l) => l !== before && l !== other)
  if (source === null) return { links: kept, takenFrom: null }
  return { links: [...kept, before ? { ...before, source } : link(joint, source)], takenFrom: other?.joint ?? null }
}

/** Changes the sign, offset or unit of one joint's link. */
export const editLink = (links: readonly JointLink[], jointId: string, change: Partial<Pick<JointLink, 'sign' | 'offset' | 'unit'>>): JointLink[] =>
  links.map((l) => (l.joint === jointId ? { ...l, ...change } : l))

/** Gives every joint that can be sent in this unit this unit: a topic sends all its angles in one. */
export function setUnit(links: readonly JointLink[], joints: readonly ModelJoint[], unit: Unit): JointLink[] {
  const can = new Set(joints.filter((j) => unitsOf(j).includes(unit)).map((j) => j.id))
  return links.map((l) => (can.has(l.joint) ? { ...l, unit } : l))
}

// --- the pose ----------------------------------------------------------------------------------------------------------------------

/** The value a link gives its joint, in radians or metres. */
export const applyLink = (l: JointLink, raw: number): number => l.sign * raw * FACTOR[l.unit] + l.offset

/** The joint values of a sample through a mapping. A joint with no number in the sample is left out, so it is never moved to a made-up angle. */
export function poseFromSample(links: readonly JointLink[], sample: JointSample): Map<string, number> {
  const at = new Map(sample.names.map((n, i) => [n, i]))
  const out = new Map<string, number>()
  for (const l of links) {
    const i = at.get(l.source)
    const v = i === undefined ? NaN : applyLink(l, sample.positions[i])
    if (Number.isFinite(v)) out.set(l.joint, v)
  }
  return out
}

// --- coverage and order --------------------------------------------------------------------------------------------------------------

export interface CoverageRow {
  joint: string
  source: string | null
  /** Radians or metres; null when the joint has no data. */
  value: number | null
  /** Why there is no data; '' for a joint that moves. */
  why: string
}

export interface Coverage {
  rows: CoverageRow[]
  moving: number
  /** Topic joints no model joint reads. */
  extra: string[]
}

export function coverageOf(joints: readonly ModelJoint[], links: readonly JointLink[], sample: JointSample | null): Coverage {
  const byJoint = new Map(links.map((l) => [l.joint, l]))
  const names = new Set(sample?.names)
  const pose = sample ? poseFromSample(links, sample) : null
  const rows = joints.map((j): CoverageRow => {
    const l = byJoint.get(j.id)
    const value = pose?.get(j.id) ?? null
    let why = ''
    if (!sample) why = 'the topic has no data yet'
    else if (!l) why = 'no topic joint is matched to it'
    else if (!names.has(l.source)) why = 'its topic joint is not in the topic'
    else if (value === null) why = 'the topic sends no position for it'
    return { joint: j.id, source: l?.source ?? null, value, why }
  })
  const read = new Set(links.map((l) => l.source))
  return { rows, moving: rows.filter((r) => r.why === '').length, extra: (sample?.names ?? []).filter((n) => !read.has(n)) }
}

/** At most `max` names, then an ellipsis. */
export const listNames = (names: readonly string[], max = 4): string => `${names.slice(0, max).join(', ')}${names.length > max ? ', …' : ''}`

/** One line for the operator, worded like the note on motor order. */
export function coverageNote(c: Coverage, sample: JointSample | null): string {
  if (!sample) return 'The topic has no data yet.'
  if (sample.names.length === 0) return 'The topic’s messages name no joints, so none can be matched.'
  const still = c.rows.filter((r) => r.why !== '').map((r) => r.joint)
  const n = still.length
  if (n === 0) return `All ${c.rows.length} joints are linked to the topic.`
  return `${n} joint${n === 1 ? ' has' : 's have'} no data from the topic and ${n === 1 ? 'does' : 'do'} not move: ${listNames(still)}.`
}

export interface OrderRow {
  joint: string
  /** The joint's place in the model, from 0. */
  modelIndex: number
  source: string | null
  /** The place of its topic joint in the message, from 0; null when it is not there. */
  dataIndex: number | null
  moved: boolean
}

export interface OrderAudit {
  rows: OrderRow[]
  /** Every joint that is at another place in the topic than in the model, in model order. */
  moved: string[]
  summary: string
}

/**
 * The model's joint order against the topic's. A mapping goes by name, so a different order does no harm here; it does to a program
 * that reads the joints by number. Places are compared among the joints both lists have, so one joint that only one list has does not
 * make all the joints after it look moved.
 */
export function auditOrder(joints: readonly ModelJoint[], links: readonly JointLink[], names: readonly string[]): OrderAudit {
  const at = new Map(names.map((n, i) => [n, i]))
  const byJoint = new Map(links.map((l) => [l.joint, l.source]))
  const rows = joints.map((j, modelIndex): OrderRow => {
    const source = byJoint.get(j.id) ?? null
    return { joint: j.id, modelIndex, source, dataIndex: source === null ? null : (at.get(source) ?? null), moved: false }
  })
  const both = rows.filter((r) => r.dataIndex !== null)
  const inData = both.slice().sort((a, b) => (a.dataIndex as number) - (b.dataIndex as number))
  both.forEach((r, i) => {
    r.moved = inData[i] !== r
  })
  const moved = rows.filter((r) => r.moved).map((r) => r.joint)
  let summary = 'Same order in the model and in the topic.'
  if (both.length === 0) summary = 'No joints to compare.'
  else if (moved.length > 0) summary = `Order differs: ${moved.length} joint${moved.length === 1 ? ' is' : 's are'} at another place in the topic than in the model.`
  else if (both.some((r) => r.dataIndex !== r.modelIndex)) summary = 'Same order, but the numbers differ because the two lists do not hold the same joints.'
  return { rows, moved, summary }
}

// --- the file and the browser's storage -------------------------------------------------------------------------------------------------

export type CheckedMapping = { ok: true; mapping: Mapping } | { ok: false; message: string }

const refuse = (message: string): { ok: false; message: string } => ({ ok: false, message })
const UNITS: readonly unknown[] = ['rad', 'deg', 'm', 'mm']

/**
 * The name a model's mapping is kept under. The id of an imported model ends in the time of the import, so the same file has a new id
 * each time; without that ending its mapping is found again.
 */
export const modelKey = (profileId: string): string => (/^(imported_.+)_[a-z0-9]+$/.exec(profileId)?.[1] ?? profileId).slice(0, LAYOUT_LIMITS.text)

/**
 * The name a mapping is kept under. Of an imported model only the file's name is known, and many are called "robot", so its joints
 * count too: another robot of the same name, or this one with other joints, has a mapping of its own.
 */
export function mappingKey(profileId: string, joints: readonly ModelJoint[]): string {
  const key = modelKey(profileId)
  if (!profileId.startsWith('imported_')) return key
  // FNV-1a, 32 bit: tells the few models of one name apart, it protects nothing
  let h = 0x811c9dc5
  for (const c of JSON.stringify(joints.map((j) => [j.id, j.slides === true]))) h = Math.imul(h ^ (c.codePointAt(0) ?? 0), 0x01000193)
  return `${key.slice(0, LAYOUT_LIMITS.text - 9)}_${(h >>> 0).toString(16).padStart(8, '0')}`
}

/** The mapping object itself, without its size or JSON step (a stored one is checked by this too). `modelId`, when given, must match. */
export function checkMappingObject(v: unknown, modelId?: string): CheckedMapping {
  if (!isObject(v) || !hasKeys(v, ['version', 'modelId', 'topic', 'joints'])) return refuse('This is not a ROCO joint mapping: its keys are missing or unknown.')
  if (v.version !== 1) return refuse('This mapping has a version this ROCO does not read.')
  if (!goodText(v.modelId) || !goodText(v.topic)) return refuse('The model or topic name in the mapping is empty, too long, or holds an angle bracket.')
  if (modelId !== undefined && v.modelId !== modelId) return refuse('This mapping is for another model, or for this one with other joints.')
  if (!Array.isArray(v.joints)) return refuse('The joints of the mapping are not a list.')
  if (v.joints.length > MAPPING_LIMITS.joints) return refuse(`The mapping has more than ${MAPPING_LIMITS.joints} joints.`)
  const joints: JointLink[] = []
  const targets = new Set<string>()
  const sources = new Set<string>()
  for (const j of v.joints as unknown[]) {
    if (!isObject(j) || !hasKeys(j, ['joint', 'source', 'sign', 'offset', 'unit'])) return refuse('A joint in the mapping has missing or unknown keys.')
    if (!goodText(j.joint) || !goodText(j.source)) return refuse('A joint name in the mapping is empty, too long, or holds an angle bracket.')
    if (j.sign !== 1 && j.sign !== -1) return refuse('A joint in the mapping has a sign that is not 1 or -1.')
    if (typeof j.offset !== 'number' || !Number.isFinite(j.offset) || Math.abs(j.offset) > MAPPING_LIMITS.offset) return refuse(`A joint in the mapping has an offset outside ±${MAPPING_LIMITS.offset}.`)
    if (!UNITS.includes(j.unit)) return refuse('A joint in the mapping has a unit that is not rad, deg, m or mm.')
    if (targets.has(j.joint)) return refuse('The mapping lists a joint of the model twice.')
    if (sources.has(j.source)) return refuse('The mapping uses a topic joint twice.')
    targets.add(j.joint)
    sources.add(j.source)
    joints.push({ joint: j.joint, source: j.source, sign: j.sign, offset: j.offset, unit: j.unit as Unit })
  }
  return { ok: true, mapping: { version: 1, modelId: v.modelId, topic: v.topic, joints } }
}

/** Why a good mapping cannot be used on this model: a joint it does not have, or a unit that does not fit how the joint moves. '' when it can. */
export function misfit(mapping: Mapping, joints: readonly ModelJoint[]): string {
  const byId = new Map(joints.map((j) => [j.id, j]))
  for (const l of mapping.joints) {
    const j = byId.get(l.joint)
    if (!j) return 'This mapping names a joint this model does not have.'
    if (!unitsOf(j).includes(l.unit)) return 'This mapping gives a joint a unit that does not fit it: a turning joint takes rad or deg, a sliding one m or mm.'
  }
  return ''
}

/** Reads the text of a mapping file for the model now open. Checks the size first, so a huge file is never parsed. */
export function validateMapping(text: string, modelId: string, joints: readonly ModelJoint[]): CheckedMapping {
  if (byteLength(text) > MAPPING_LIMITS.fileBytes) return refuse(`The file is larger than ${MAPPING_LIMITS.fileBytes / 1024} kB, which is more than a mapping needs.`)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return refuse('The file is not valid JSON.')
  }
  const c = checkMappingObject(parsed, modelId)
  const why = c.ok ? misfit(c.mapping, joints) : ''
  return why ? refuse(why) : c
}

export const mappingToJson = (mapping: Mapping): string => JSON.stringify(mapping, null, 2)

const UNREADABLE = 'The mappings saved in this browser could not be read, so nothing was changed. Clearing this site’s data starts them again.'
const WONT_STORE = 'The browser would not store the mapping.'
/** A stored value larger than this is not read. localStorage itself holds about 5 MB. */
const STORED_BYTES = 5 * 1024 * 1024

/** The stored value as a whole, or null when it is not a good one (then it is neither read nor overwritten). A Map, so `__proto__` is only a key. */
function readAll(storage: LayoutStorage): Map<string, Mapping> | null {
  let parsed: unknown
  try {
    const raw = storage.getItem(MAPPING_STORAGE_KEY)
    if (raw === null || raw === '') return new Map()
    if (byteLength(raw) > STORED_BYTES) return null
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isObject(parsed)) return null
  const out = new Map<string, Mapping>()
  for (const [key, item] of Object.entries(parsed)) {
    const c = checkMappingObject(item, key)
    if (!c.ok || out.size >= MAPPING_LIMITS.models) return null
    out.set(key, c.mapping)
  }
  return out
}

function writeAll(storage: LayoutStorage, all: Map<string, Mapping>): { ok: true } | { ok: false; message: string } {
  try {
    storage.setItem(MAPPING_STORAGE_KEY, JSON.stringify(Object.fromEntries(all)))
    return { ok: true }
  } catch {
    return refuse(WONT_STORE)
  }
}

/** The mapping saved for a model, or null when there is none or it does not fit the model. `broken`: the stored value is not readable. */
export function loadMapping(storage: LayoutStorage, modelId: string, joints: readonly ModelJoint[]): { mapping: Mapping | null; broken: boolean } {
  const all = readAll(storage)
  const mapping = all?.get(modelId) ?? null
  return { mapping: mapping && misfit(mapping, joints) === '' ? mapping : null, broken: all === null }
}

/** Saves a mapping for its model, in place of the one it had. */
export function saveMapping(storage: LayoutStorage, mapping: Mapping): { ok: true } | { ok: false; message: string } {
  const c = checkMappingObject(mapping)
  if (!c.ok) return c
  const all = readAll(storage)
  if (!all) return refuse(UNREADABLE)
  all.delete(c.mapping.modelId)
  while (all.size >= MAPPING_LIMITS.models) all.delete(all.keys().next().value as string)
  all.set(c.mapping.modelId, c.mapping)
  return writeAll(storage, all)
}

export function deleteMapping(storage: LayoutStorage, modelId: string): { ok: true } | { ok: false; message: string } {
  const all = readAll(storage)
  if (!all) return refuse(UNREADABLE)
  all.delete(modelId)
  return writeAll(storage, all)
}
