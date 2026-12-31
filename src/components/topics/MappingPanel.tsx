import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Box, Check, Download, FolderInput, RotateCcw, Square, Trash2 } from 'lucide-react'
import type { ConnectionStatus } from '../../types/telemetry'
import type { RobotProfile } from '../../config/robotRegistry'
import type { TopicStore, TopicSnapshot } from '../../topics/topicStore'
import type { LayoutStorage } from '../../topics/layouts'
import {
  MAPPING_LIMITS,
  auditOrder,
  coverageNote,
  coverageOf,
  deleteMapping,
  editLink,
  listNames,
  loadMapping,
  mappingKey,
  mappingToJson,
  matchNames,
  motorNote,
  poseFromSample,
  relink,
  saveMapping,
  setUnit,
  sourceKind,
  suggestMapping,
  unitsOf,
  validateMapping,
  type JointLink,
  type JointSample,
  type Mapping,
  type ModelJoint,
  type SourceKind,
  type Unit,
} from '../../topics/mapping'
import { LATE_MS, lateText } from '../../topics/dataDelay'
import { setTopicPose, stopTopicPose } from '../../topics/topicPose'
import { downloadText, fileStamp } from '../../utils/download'
import { loadPart } from '../../utils/loadPart'
import type { SceneQuality } from '../DigitalTwin'
import { ErrorBoundary } from '../ErrorBoundary'
import { useThrottled } from './useThrottled'

const DigitalTwin = lazy(() => loadPart(() => import('../DigitalTwin')).then((m) => ({ default: m.DigitalTwin })))

/** The table of joints is drawn at most this often, whatever the rate of the topic. The 3D view does not wait for it. */
const TABLE_EVERY_MS = 250
/** A topic that sent nothing for this long is said to be silent: the 3D model then stands still in its last pose. */
const SILENT_MS = 2000
const NONE = ''
const NO_NAMES: readonly string[] = []
/** Holds the model in its resting pose while its topic has sent nothing, so no other data is shown under the topic's name. */
const NO_VALUES: ReadonlyMap<string, number> = new Map()
const NO_STORAGE = 'This browser does not allow saving here, so the mapping lasts only until the page is closed. Export keeps it as a file.'

interface MappingPanelProps {
  store: TopicStore
  snap: TopicSnapshot
  profile: RobotProfile
  // what the 3D view needs, passed on as it is
  status: ConnectionStatus
  quality: SceneQuality
  canPose: boolean
  onFilesDropped: (files: File[]) => void
  /** For a recording: its position. The topic is then silent by the time of the recording, not by the clock on the wall. */
  positionNs?: bigint
}

/** What the person changed since the page opened: the links for one topic, and whether they move the model. */
interface Edit {
  topic: string
  links: JointLink[]
  inUse: boolean
}

function storage(): LayoutStorage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

/** The kinds of topic that give joint angles. The others only name parts of the robot. */
const movesJoints = (kind: SourceKind | null) => kind === 'jointstate' || kind === 'lowstate'

const button = 'inline-flex items-center gap-2 rounded-lg border border-line-bold bg-raised px-3 min-h-9 text-sm font-semibold text-ink hover:border-line-hot disabled:opacity-50 disabled:hover:border-line-bold'
const field = 'rounded-md border border-line-bold bg-raised px-2 min-h-9 text-sm text-ink min-w-0 max-w-full'
const label = 'flex min-w-0 max-w-full items-center gap-2 text-sm text-ink-soft'

/**
 * Moves the 3D model with the joints of a topic: choose the topic, look at which topic joint was matched to which joint of the
 * model, correct it, use it. The mapping is kept in this browser for the model. Only the view on this page moves; nothing is sent.
 */
export function MappingPanel({ store, snap, profile, status, quality, canPose, onFilesDropped, positionNs }: MappingPanelProps) {
  const headingId = useId()
  const joints: readonly ModelJoint[] = profile.joints
  const model = useMemo(() => mappingKey(profile.id, joints), [profile.id, joints])

  const [version, setVersion] = useState(0)
  // the changes made for the bridge wait while a recording is open; those for a recording go with it
  const inFile = positionNs !== undefined
  const [bridgeEdit, setBridgeEdit] = useState<Edit | null>(null)
  const [fileEdit, setFileEdit] = useState<{ store: TopicStore; edit: Edit | null } | null>(null)
  const edit = !inFile ? bridgeEdit : fileEdit?.store === store ? fileEdit.edit : null
  const setEdit = (next: Edit | null) => (inFile ? setFileEdit({ store, edit: next }) : setBridgeEdit(next))
  const [saidOf, setSaidOf] = useState({ text: '', store })
  const message = saidOf.store === store ? saidOf.text : ''
  // the same sentence said twice is not announced twice by a screen reader, so every other one ends in a no-break space
  const [said, setSaid] = useState(0)
  const say = (text: string) => {
    setSaidOf({ text, store })
    setSaid((n) => n + 1)
  }
  const file = useRef<HTMLInputElement>(null)
  const picker = useRef<HTMLSelectElement>(null)

  const { sources, base } = useMemo(() => {
    const kinds = snap.channels.map((c) => ({ topic: c.topic, kind: sourceKind(c.type) }))
    return {
      sources: kinds.filter((c) => c.kind !== null && c.kind !== 'base'),
      base: kinds.filter((c) => c.kind === 'base').map((c) => c.topic),
    }
  }, [snap.channels])
  // read again only after a change (`version`) or for another model: the surface renders up to 30 times a second while data flows
  const { mapping: saved, broken } = useMemo(() => {
    const s = storage()
    return s ? loadMapping(s, model, joints) : { mapping: null, broken: false }
  }, [version, model, joints]) // oxlint-disable-line react-hooks/exhaustive-deps

  const topic = snap.jointTopic
  const kind = sources.find((c) => c.topic === topic)?.kind ?? null
  const movable = movesJoints(kind)
  const sample = snap.joints
  const names = sample?.names ?? NO_NAMES
  const suggestion = useMemo(() => (kind ? suggestMapping(kind, names, joints) : []), [kind, names, joints])

  // the links on the screen: what the person changed for this topic, else what was saved for it, else the suggestion
  const mine = edit !== null && edit.topic === topic ? edit : null
  const fromSaved = saved !== null && saved.topic === topic
  const links = mine?.links ?? (fromSaved ? saved.joints : suggestion)
  const inUse = movable && (mine?.inUse ?? fromSaved)
  const motors = kind === 'lowstate' ? motorNote(profile.motorOrder, profile.motorMatch, links, suggestion) : null

  // the sample that was still the newest after SILENT_MS
  const [stale, setStale] = useState<JointSample | null>(null)
  const silent = sample !== null && (inFile ? positionNs - sample.receiveNs > BigInt(SILENT_MS) * 1_000_000n : sample === stale)
  const late = snap.delayMs >= LATE_MS
  const state = sample === null ? 'waiting' : silent ? 'silent' : late ? 'late' : 'live'
  const pose = useMemo(() => (inUse ? (sample ? poseFromSample(links, sample) : NO_VALUES) : null), [inUse, links, sample])
  useEffect(() => {
    if (pose && topic !== null) setTopicPose(profile.id, topic, pose, state)
    else stopTopicPose()
  }, [pose, topic, profile.id, state])
  useEffect(() => stopTopicPose, [])
  useEffect(() => {
    if (!sample || inFile) return
    const id = setTimeout(() => setStale(sample), SILENT_MS)
    return () => clearTimeout(id)
  }, [sample, inFile])

  /** Keeps the mapping in this browser. Returns a sentence when it could not be kept, or ''. */
  const keep = (mapping: Mapping): string => {
    const s = storage()
    if (!s) return NO_STORAGE
    const r = saveMapping(s, mapping)
    setVersion((v) => v + 1)
    return r.ok ? '' : r.message
  }
  /** Shows these links; while the mapping is in use the change is applied and kept at once. */
  const change = (next: JointLink[], what: string) => {
    if (topic === null) return
    setEdit({ topic, links: next, inUse })
    const left = inUse ? keep({ version: 1, modelId: model, topic, joints: next }) : ''
    say([what, left].filter(Boolean).join(' '))
  }
  const use = () => {
    if (topic === null) return
    setEdit({ topic, links, inUse: true })
    const left = keep({ version: 1, modelId: model, topic, joints: links })
    say(`The 3D model moves with ${topic}. ${left || 'The mapping is saved for this model.'}`)
  }
  const pick = (next: string) => {
    // what was said was about the topic before
    setSaidOf({ text: '', store })
    store.mapJoints(next || null)
  }
  const stop = () => {
    if (topic === null) return
    setEdit({ topic, links, inUse: false })
    say('Stopped. The topic does not move the 3D model any more.')
  }
  const forget = () => {
    const s = storage()
    const r = s ? deleteMapping(s, model) : null
    if (r && !r.ok) {
      say(r.message)
      return
    }
    setEdit(null)
    setVersion((v) => v + 1)
    // the button goes away with the saved mapping, so focus would fall to the page: put it on the topic list
    picker.current?.focus()
    say('The saved mapping is deleted.')
  }
  const doExport = () => {
    if (topic === null) return
    const safe = model.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40) || 'model'
    downloadText(`roco_mapping_${safe}_${fileStamp()}.json`, mappingToJson({ version: 1, modelId: model, topic, joints: links }), 'application/json')
    say('Exported the mapping as a file.')
  }
  const doImport = async (f: File | undefined) => {
    if (!f) return
    // the size is known before the file is read, so a huge file is never loaded
    if (f.size > MAPPING_LIMITS.fileBytes) {
      say(`The file is larger than ${MAPPING_LIMITS.fileBytes / 1024} kB, which is more than a mapping needs.`)
      return
    }
    let text: string
    try {
      text = await f.text()
    } catch {
      say('The file could not be read.')
      return
    }
    const c = validateMapping(text, model, joints)
    if (!c.ok) {
      say(c.message)
      return
    }
    const replaced = saved !== null
    const left = keep(c.mapping)
    setEdit({ topic: c.mapping.topic, links: c.mapping.joints, inUse: true })
    const listed = store.getSnapshot().channels.some((ch) => ch.topic === c.mapping.topic && movesJoints(sourceKind(ch.type)))
    if (listed) store.mapJoints(c.mapping.topic)
    say(`Imported the mapping${replaced ? ', replacing the saved one' : ''}. ${listed ? 'It is in use.' : 'Its topic is not listed now; choose it when it is.'}${left ? ` ${left}` : ''}`)
  }

  if (snap.channels.length === 0) return null
  return (
    <section aria-labelledby={headingId} className="rounded-xl border border-line bg-surface/80 p-3 flex flex-col gap-2">
      <h2 id={headingId} className="text-base font-semibold text-ink flex items-center gap-2">
        <Box className="w-4 h-4 text-accent" aria-hidden="true" />
        Move the 3D model with a topic
      </h2>
      <div className="flex flex-wrap items-center gap-2">
        {sources.length > 0 && (
          <label className={label}>
            Joint topic
            <select ref={picker} value={kind ? (topic ?? NONE) : NONE} onChange={(ev) => pick(ev.target.value)} className={`${field} font-mono`}>
              <option value={NONE}>None</option>
              {sources.map((c) => (
                <option key={c.topic} value={c.topic}>{c.topic}</option>
              ))}
            </select>
          </label>
        )}
        {movable && (inUse
          ? (
              <button type="button" onClick={stop} className={button}>
                <Square className="w-4 h-4" aria-hidden="true" />
                Stop
              </button>
            )
          : (
              <button type="button" onClick={use} disabled={links.length === 0} className={button}>
                <Check className="w-4 h-4" aria-hidden="true" />
                Use this mapping
              </button>
            ))}
        {movable && (
          <button type="button" onClick={() => change(suggestion, 'Back to the suggested mapping.')} disabled={links === suggestion || suggestion.length === 0} className={button}>
            <RotateCcw className="w-4 h-4" aria-hidden="true" />
            Suggest again
          </button>
        )}
        {movable && (
          <button type="button" onClick={doExport} disabled={links.length === 0} className={button}>
            <Download className="w-4 h-4" aria-hidden="true" />
            Export mapping
          </button>
        )}
        <button type="button" onClick={() => file.current?.click()} className={button}>
          <FolderInput className="w-4 h-4" aria-hidden="true" />
          Import mapping
        </button>
        <input
          ref={file}
          type="file"
          accept=".json,application/json"
          tabIndex={-1}
          aria-hidden="true"
          className="hidden"
          onChange={(ev) => {
            const f = ev.target.files?.[0]
            ev.target.value = ''
            void doImport(f)
          }}
        />
        {saved && (
          <button type="button" onClick={forget} className={button}>
            <Trash2 className="w-4 h-4" aria-hidden="true" />
            Forget the saved mapping
          </button>
        )}
      </div>

      {sources.length === 0 && <p className="text-sm text-ink-soft">No topic here names joints. ROCO reads them from JointState and LowState topics.</p>}
      {topic !== null && kind === null && <p className="text-sm text-ink-soft break-words">{topic} is not listed now, or it names no joints any more.</p>}
      {base.length > 0 && <p className="text-xs text-ink-muted break-words">For the base of the robot: {listNames(base)}. ROCO does not move the base from a topic yet.</p>}
      {saved && !fromSaved && <p className="text-xs text-ink-muted break-words">A mapping for {saved.topic} is saved for this model. Choose that topic to use it.</p>}
      {movable && fromSaved && !mine && <p className="text-xs text-ink-muted">Using the mapping saved for this model.</p>}
      {motors && <p className={`break-words ${motors.warn ? 'text-sm text-warn-ink' : 'text-xs text-ink-muted'}`}>{motors.text}</p>}
      <p role="status" className="text-xs text-ink-muted min-h-4 break-words">
        {message ? message + (said % 2 ? '\u00A0' : '') : broken ? 'The mappings saved in this browser could not be read, so none is used and none can be saved.' : ''}
      </p>

      {kind === 'tf' && topic !== null && <FrameTable key={topic} urdfPath={profile.urdfPath} frames={names} />}
      {movable && topic !== null && (
        <>
          {inUse && (
            <div className="h-[26rem]">
              <ErrorBoundary label="The 3D view" inWorkbench>
                <Suspense fallback={<div role="status" className="h-full flex items-center justify-center text-sm text-ink-soft">Loading 3D view…</div>}>
                  <DigitalTwin status={status} activeProfile={profile} quality={quality} canPose={canPose} onFilesDropped={onFilesDropped} inWorkbench />
                </Suspense>
              </ErrorBoundary>
            </div>
          )}
          <JointTable key={`${inFile ? 'file' : 'bridge'}|${topic}`} joints={joints} links={links} sample={sample} silent={silent} delayMs={snap.delayMs} inFile={inFile} />
          <LinkEditor joints={joints} links={links} names={names} onChange={change} />
        </>
      )}
    </section>
  )
}

const cell = 'py-1 pr-3'
const fmt = (v: number, slides: boolean | undefined) => (slides ? `${v.toFixed(4)} m` : `${v.toFixed(3)} rad`)

/** Which joints move and why the others do not, and the order of the joints in the model against their order in the topic. */
function JointTable({ joints, links, sample, silent, delayMs, inFile }: { joints: readonly ModelJoint[]; links: readonly JointLink[]; sample: JointSample | null; silent: boolean; delayMs: number; inFile: boolean }) {
  const shown = useThrottled(sample, TABLE_EVERY_MS)
  const names = shown?.names ?? NO_NAMES
  const coverage = useMemo(() => coverageOf(joints, links, shown), [joints, links, shown])
  const order = useMemo(() => auditOrder(joints, links, names), [joints, links, names])
  return (
    <div className="flex flex-col gap-1 text-sm text-ink-soft">
      <p>
        {!silent
          ? inFile && !shown
            ? 'The topic has no message in the seconds before this position.'
            : `${coverageNote(coverage, shown)}${shown && lateText(delayMs) ? ` These values are ${lateText(delayMs)} old, not the robot now.` : ''}`
          : inFile
            ? `The topic sent nothing for over ${SILENT_MS / 1000} s before this position. These are its last values.`
            : `Nothing has come from the topic for over ${SILENT_MS / 1000} s. These are its last values, not the robot now.`}
      </p>
      {names.length > 0 && (
        <p className="break-words">
          {order.summary}
          {order.moved.length > 0 && ` Moved: ${order.moved.join(', ')}. The mapping goes by joint, so the 3D model is right; a program that reads the joints by number is not.`}
        </p>
      )}
      {coverage.extra.length > 0 && <p className="break-words">Topic joints that move nothing here: {listNames(coverage.extra, 8)}.</p>}
      <details>
        <summary className="cursor-pointer min-h-6 font-semibold text-ink">
          Joints: {coverage.moving} of {joints.length} linked
        </summary>
        <div className="relative overflow-x-auto" tabIndex={0} role="group" aria-label="Joints of the model, scrolls sideways">
          <table className="w-full text-xs">
            <caption className="sr-only">Joints of the model, the topic joint each one reads, and its place in both lists</caption>
            <thead>
              <tr className="text-left text-ink-muted">
                <th scope="col" className={cell}>In the model</th>
                <th scope="col" className={cell}>Joint</th>
                <th scope="col" className={cell}>Topic joint</th>
                <th scope="col" className={cell}>In the topic</th>
                <th scope="col" className={cell}>Value</th>
                <th scope="col" className={cell}>State</th>
              </tr>
            </thead>
            <tbody>
              {coverage.rows.map((r, i) => {
                const o = order.rows[i]
                return (
                  <tr key={r.joint} className="border-t border-line/70 align-top">
                    <td className={cell}>{o.modelIndex}</td>
                    <th scope="row" className={`${cell} text-left font-mono font-normal text-ink`}>{r.joint}</th>
                    <td className={`${cell} font-mono`}>{r.source ?? '—'}</td>
                    <td className={cell}>{o.dataIndex === null ? '—' : `${o.dataIndex}${o.moved ? ' (moved)' : ''}`}</td>
                    <td className={`${cell} font-mono whitespace-nowrap`}>{r.value === null ? '—' : fmt(r.value, joints[i].slides)}</td>
                    <td className={cell}>{r.why ? `No data: ${r.why}` : silent ? 'Last value' : 'Receiving'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  )
}

interface LinkEditorProps {
  joints: readonly ModelJoint[]
  links: readonly JointLink[]
  names: readonly string[]
  /** The new links, and a sentence on what changed. */
  onChange: (links: JointLink[], what: string) => void
}

/** Changes how one joint reads the topic: which topic joint, its sign, its unit and an offset. */
function LinkEditor({ joints, links, names, onChange }: LinkEditorProps) {
  const [jointId, setJointId] = useState(joints[0]?.id ?? NONE)
  // the offset as it is typed: "-" or "0." is not a number yet, so it is kept as text until it is one
  const [typed, setTyped] = useState<string | null>(null)
  const joint = joints.find((j) => j.id === jointId)
  if (!joint) return null
  const l = links.find((x) => x.joint === jointId)
  const own = joint.slides ? 'm' : 'rad'
  const offsetOk = typed === null || (typed.trim() !== '' && Math.abs(Number(typed)) <= MAPPING_LIMITS.offset)

  const setSource = (source: string) => {
    const r = relink(links, joint, source || null)
    const what = source ? `${jointId} now reads ${source}.` : `${jointId} reads no topic joint now.`
    onChange(r.links, r.takenFrom ? `${what} ${r.takenFrom} does not read it any more.` : what)
  }
  const setOffset = (text: string) => {
    setTyped(text)
    const v = Number(text)
    if (text.trim() !== '' && Math.abs(v) <= MAPPING_LIMITS.offset) onChange(editLink(links, jointId, { offset: v }), `Offset of ${jointId} is ${v} ${own}.`)
  }
  return (
    <fieldset className="border-t border-line/70 pt-2 flex flex-wrap items-center gap-2 min-w-0">
      <legend className="sr-only">Change one joint</legend>
      <label className={label}>
        Joint
        <select
          value={jointId}
          onChange={(ev) => {
            setJointId(ev.target.value)
            setTyped(null)
          }}
          className={`${field} font-mono`}
        >
          {joints.map((j) => (
            <option key={j.id} value={j.id}>{j.id}</option>
          ))}
        </select>
      </label>
      <label className={label}>
        reads
        <select value={l?.source ?? NONE} onChange={(ev) => setSource(ev.target.value)} className={`${field} font-mono`}>
          <option value={NONE}>No topic joint</option>
          {l && !names.includes(l.source) && <option value={l.source}>{l.source} (not in the topic)</option>}
          {names.map((n) => (
            <option key={n} value={n}>{n}</option>
          ))}
        </select>
      </label>
      {l && (
        <>
          <label className={`${label} min-h-9`}>
            <input type="checkbox" checked={l.sign === -1} onChange={(ev) => onChange(editLink(links, jointId, { sign: ev.target.checked ? -1 : 1 }), `${jointId} is ${ev.target.checked ? 'reversed' : 'not reversed'}.`)} className="w-4 h-4" />
            Reversed
          </label>
          <label className={label}>
            Unit
            <select value={l.unit} onChange={(ev) => onChange(editLink(links, jointId, { unit: ev.target.value as Unit }), `${jointId} is read in ${ev.target.value}.`)} className={field}>
              {unitsOf(joint).map((u) => (
                <option key={u} value={u}>{u}</option>
              ))}
            </select>
          </label>
          <button type="button" onClick={() => onChange(setUnit(links, joints, l.unit), `All joints that can be are read in ${l.unit}.`)} className={button}>
            {l.unit} for all joints
          </button>
          <label className={label}>
            Offset ({own})
            <input
              type="number"
              step="any"
              min={-MAPPING_LIMITS.offset}
              max={MAPPING_LIMITS.offset}
              value={typed ?? String(l.offset)}
              aria-invalid={!offsetOk}
              onChange={(ev) => setOffset(ev.target.value)}
              onBlur={() => setTyped(null)}
              className={`${field} w-28 font-mono`}
            />
          </label>
        </>
      )}
    </fieldset>
  )
}

/** The frames of a TF topic against the links of the model, by name. ROCO does not move the model from TF yet, and says so. */
function FrameTable({ urdfPath, frames }: { urdfPath: string; frames: readonly string[] }) {
  const [parts, setParts] = useState<readonly string[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const stop = new AbortController()
    fetch(urdfPath, { signal: stop.signal })
      .then((res) => (res.ok ? res.text() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((text) => {
        const doc = new DOMParser().parseFromString(text, 'application/xml')
        setParts([...doc.querySelectorAll('robot > link[name]')].map((el) => el.getAttribute('name') ?? ''))
      })
      .catch(() => {
        if (!stop.signal.aborted) setFailed(true)
      })
    return () => stop.abort()
  }, [urdfPath])
  const linkOf = useMemo(() => new Map([...matchNames(frames, parts ?? NO_NAMES)].map(([part, frame]) => [frame, part])), [frames, parts])
  return (
    <div className="flex flex-col gap-1 text-sm text-ink-soft">
      <p>This topic gives the place of frames, not joint angles. ROCO shows which link of the model each frame means; it does not move the model from TF yet.</p>
      {failed && <p>The links of the model could not be read, so no frame can be matched.</p>}
      {frames.length === 0 ? (
        <p>The topic has no data yet.</p>
      ) : (
        <details>
          <summary className="cursor-pointer min-h-6 font-semibold text-ink">
            Frames: {linkOf.size} of {frames.length} match a link
          </summary>
          <div className="relative overflow-x-auto" tabIndex={0} role="group" aria-label="Frames of the topic, scrolls sideways">
            <table className="w-full text-xs">
              <caption className="sr-only">Frames of the topic and the link of the model each one means</caption>
              <thead>
                <tr className="text-left text-ink-muted">
                  <th scope="col" className={cell}>Frame</th>
                  <th scope="col" className={cell}>Link</th>
                </tr>
              </thead>
              <tbody>
                {frames.map((f) => (
                  <tr key={f} className="border-t border-line/70 align-top">
                    <th scope="row" className={`${cell} text-left font-mono font-normal text-ink`}>{f}</th>
                    <td className={`${cell} font-mono`}>{linkOf.get(f) ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </div>
  )
}
