import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type ReactNode } from 'react'
import { ArrowLeft, Layers, Play, X } from 'lucide-react'
import { TopicStore, type WorkerLike } from '../../topics/topicStore'
import { bridgeSocketAllowed } from '../../topics/bridgeV2'
import type { FieldEntry } from '../../topics/fieldIndex'
import type { RecordingSource } from '../../topics/recordingSource'
import { MAX_FIELDS } from '../../topics/fieldRing'
import { isAngleField, type SeriesOptions } from '../../topics/series'
import { applyLayout, layoutFromState, type Layout } from '../../topics/layouts'
import { lateText } from '../../topics/dataDelay'
import { modelKey } from '../../topics/mapping'
import { HOSTED, telemetryService } from '../../services/telemetryStream'
import { plural } from '../../utils/plural'
import { shownAddress } from '../../utils/shownAddress'
import type { ConnectionStatus } from '../../types/telemetry'
import { collectDroppedFiles } from '../../utils/droppedFiles'
import type { RobotProfile } from '../../config/robotRegistry'
import type { SceneQuality } from '../DigitalTwin'
import { TopicList } from './TopicList'
import { TopicEntry } from './TopicEntry'
import { FieldSearch } from './FieldSearch'
import { McapOpen } from './McapOpen'
import { Inspector } from './Inspector'
import { TopicPlot } from './TopicPlot'
import { LayoutMenu } from './LayoutMenu'
import { MappingPanel } from './MappingPanel'
import { RecordingControls } from './RecordingControls'
import { useRecording } from './useRecording'
import { PartNotLoaded } from '../ErrorBoundary'

interface TopicsSurfaceProps {
  /** The sample recording plays in place of a bridge: no socket is opened then. */
  sample: boolean
  wsUrl: string
  /** Whose state and alerts the page's header shows (utils/monitorFormat.ts, headerSource). */
  headerSource: string
  /** The page's sample banner, or null. While a recording is open it stands here, at the top of what scrolls: above the page it would leave too little room. */
  sampleBanner: ReactNode
  /** Tells the page whether a recording is open here, and so where the sample banner stands. */
  onRecordingOpen: (open: boolean) => void
  /** A recording chosen on the start screen. */
  initialFile: File | null
  /** The robot whose layouts and joint mapping are kept, and whose 3D model a topic can move. */
  profile: RobotProfile
  // for the 3D view, passed on as they are
  status: ConnectionStatus
  quality: SceneQuality
  canPose: boolean
  onFilesDropped: (files: File[]) => void
  /** The bridge reads ROS 2 topics through rclpy. */
  rclpy: boolean
  /** To the G1 monitor. Left out with a ROS 2 bridge, which has no G1 state to show there. */
  onBack?: () => void
}

const fmtBytes = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1024).toFixed(0)} kB`)
const fmtSpan = (ns: bigint) => {
  const s = Number(ns) / 1e9
  return s >= 3600 ? `${(s / 3600).toFixed(1)} h` : s >= 60 ? `${(s / 60).toFixed(1)} min` : `${s.toFixed(1)} s`
}

/** What the person chose to look at. The bridge keeps its own while a recording is open; every recording starts with a new one. */
interface View {
  picked: string | null
  // the plot's window and how each field is drawn live here (not in the plot), so a saved layout can set them
  windowS: number
  opts: Record<string, SeriesOptions>
  note: string
}
const NEW_VIEW: View = { picked: null, windowS: 10, opts: {}, note: '' }
/** Names listed when a layout asks for topics that the recording does not have; more are counted. */
const MISSING_NAMED = 5

/** A small computed recording (scripts/make_sample_mcap.mjs). It is fetched only when its button is pressed. */
const SAMPLE_URL = `${import.meta.env.BASE_URL}demo/workbench-sample.mcap`

const isMcap = (f: File) => /\.mcap$/i.test(f.name)
const noSubscription = () => () => {}
const noTransport = () => null

/**
 * The topic workbench: the topics of a bridge that speaks protocol 2, or of a recording the user opens and plays. It is a separate surface
 * from the G1 monitor and loads only when it is opened. It reads; it has no way to publish or command anything.
 */
export default function TopicsSurface({ sample, wsUrl, headerSource, sampleBanner, onRecordingOpen, initialFile, profile, status: feed, quality, canPose, onFilesDropped, rclpy, onBack }: TopicsSurfaceProps) {
  // one store (one second socket and one worker) per page address; the app keys this component by the address
  const store = useMemo(
    () =>
      new TopicStore({
        bridge: { url: wsUrl, allowed: () => bridgeSocketAllowed({ search: location.search, hosted: HOSTED, sampleNow: telemetryService.isSample() }) },
        makeWorker: () => new Worker(new URL('../../workers/topicWorker.ts', import.meta.url), { type: 'module' }) as unknown as WorkerLike,
      }),
    [wsUrl]
  )
  const rec = useRecording(initialFile)
  const recording = rec.state.phase === 'open' ? rec.state.recording : null
  const source = recording?.source ?? null
  // before the browser draws, so the banner is never shown twice or not at all; also when this surface leaves the page or fails
  const isOpen = recording !== null
  useLayoutEffect(() => {
    onRecordingOpen(isOpen)
    return () => onRecordingOpen(false)
  }, [isOpen, onRecordingOpen])
  // everything below shows this one: the recording while one is open, else the bridge, which goes on in the background
  const active = recording?.store ?? store
  const snap = useSyncExternalStore(active.subscribe, active.getSnapshot)
  const transport = useSyncExternalStore(source?.subscribe ?? noSubscription, source?.getTransport ?? noTransport)

  // while the sample plays there is no bridge: no socket. When the sample ends (Settings, Reconnect) the socket opens by itself.
  useEffect(() => {
    if (sample) store.close()
    else store.open()
  }, [store, sample])
  useEffect(() => () => store.dispose(), [store])

  const [bridgeView, setBridgeView] = useState(NEW_VIEW)
  const [fileView, setFileView] = useState<{ of: RecordingSource | null; view: View }>({ of: null, view: NEW_VIEW })
  const { picked, windowS, opts, note } = !source ? bridgeView : fileView.of === source ? fileView.view : NEW_VIEW
  const setView = (part: Partial<View>) => {
    if (source) setFileView((f) => ({ of: source, view: { ...(f.of === source ? f.view : NEW_VIEW), ...part } }))
    else setBridgeView((v) => ({ ...v, ...part }))
  }
  const setPicked = (topic: string) => setView({ picked: topic })
  const setWindowS = (s: number) => {
    setView({ windowS: s })
    source?.setWindow(s)
  }
  const names = useMemo(() => snap.channels.map((c) => c.topic), [snap.channels])
  const plotField = (topic: string, path: string) => {
    setView({ note: active.plot(topic, path) ? '' : `${MAX_FIELDS} fields are plotted already. Remove one to plot another.` })
  }
  const plot = (e: FieldEntry) => {
    active.show(e.topic)
    if (!e.dynamic) plotField(e.topic, e.path)
    setPicked(e.topic)
  }
  const showTopic = (topic: string) => {
    active.show(topic)
    setPicked(topic)
  }
  const inspect = (e: FieldEntry) => {
    active.show(e.topic)
    setPicked(e.topic)
  }
  // the topic the inspector shows: the one chosen last, while it is still shown; else the first shown
  const inspected = snap.shown.some((s) => s.topic === picked) ? picked : (snap.shown[0]?.topic ?? null)
  const plottedHere = useMemo(() => new Set(snap.plotted.filter((p) => p.topic === inspected).map((p) => p.path)), [snap.plotted, inspected])

  // an imported robot has a new id at each import: its layouts are kept under the part that stays
  const robotKey = modelKey(profile.id)
  const capture = (name: string): Layout => {
    const now = active.liveState()
    const first = now.shown.some((s) => s.topic === picked) ? picked : (now.shown[0]?.topic ?? null)
    return layoutFromState({ ...now, windowS, opts, inspected: first }, robotKey, name, (path) => ({ mode: 'raw', degrees: isAngleField(path) }))
  }
  const applySaved = (layout: Layout): string => {
    const r = applyLayout(active, layout)
    if (r.windowS !== null) setWindowS(r.windowS)
    setView({ opts: r.opts, note: '', ...(r.inspect ? { picked: r.inspect } : {}) })
    active.mapJoints(r.model)
    const left = r.notPlotted > 0 ? [`${r.notPlotted} fields could not be plotted.`] : []
    if (recording) {
      const has = new Set(active.getSnapshot().channels.map((c) => c.topic))
      const missing = active.liveState().shown.flatMap((s) => (has.has(s.topic) ? [] : [s.topic]))
      const more = missing.length - MISSING_NAMED
      if (missing.length) left.push(`Not in this recording${transport?.scanning != null ? ' so far' : ''}: ${missing.slice(0, MISSING_NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}.`)
    }
    return left.join(' ')
  }

  // each file opened and each press of the sample button counts one: a sample that arrives after that is not opened over the newer choice
  const asked = useRef(0)
  const [sampleNote, setSampleNote] = useState('')
  const openFile = (file: File) => {
    asked.current++
    setSampleNote('')
    rec.open(file)
  }
  const trySample = async () => {
    const mine = ++asked.current
    setSampleNote('Loading the sample recording…')
    try {
      const res = await fetch(SAMPLE_URL)
      if (!res.ok) throw new Error(String(res.status))
      const file = new File([await res.blob()], 'workbench-sample.mcap')
      if (asked.current === mine) openFile(file)
    } catch {
      if (asked.current === mine) setSampleNote('The sample recording could not be loaded. Check the connection and try again.')
    }
  }

  /** Files dropped on this page, or on its 3D view: a recording is opened here, a robot model goes to the import dialog. */
  const takeFiles = (files: File[]) => {
    const mcap = files.find(isMcap)
    if (mcap) openFile(mcap)
    else if (files.length) onFilesDropped(files)
  }
  const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files')
  const onDrop = async (e: DragEvent) => {
    // the 3D view takes what is dropped on it, and hands it to takeFiles too
    if (e.defaultPrevented || !hasFiles(e)) return
    e.preventDefault()
    try {
      takeFiles(await collectDroppedFiles(e.dataTransfer))
    } catch {
      setView({ note: 'The dropped files could not be read.' })
    }
  }
  // the workbench and the line above it take dropped files; anywhere else the browser opens them itself
  const takesDrops = {
    onDragOver: (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault()
    },
    onDrop: (e: DragEvent) => void onDrop(e),
  }

  const live = recording === null
  const late = lateText(snap.delayMs)
  const notLoaded = rec.state.phase === 'failed' && rec.state.notLoaded ? rec.state.message : null
  // the reader and the decoder are the same file, so both can be missing: one message and one button for the two
  const needsReload = notLoaded ?? snap.decoderStopped
  let status: string
  if (recording && snap.state !== 'ready') status = `Reading ${recording.name}…`
  else if (recording && transport)
    status =
      recording.messageCount === null
        ? `${recording.name}: reading the file; ${plural(snap.channels.length, 'topic')} so far.`
        : `${recording.name}: ${plural(snap.channels.length, 'topic')}, ${plural(recording.messageCount, 'message')} over ${fmtSpan(transport.endNs - transport.startNs)} (${fmtBytes(recording.size)}).`
  else if (rec.state.phase === 'opening') status = `Reading ${rec.state.name}… ${Math.round(rec.state.fraction * 100)} %`
  else if (rec.state.phase === 'failed') status = `${rec.state.name} could not be opened.${notLoaded ? '' : ` ${rec.state.message}`}`
  else if (sample) status = 'The sample recording is playing, so there is no bridge to ask for topics. Open a recording here, or leave the sample (Settings, Reconnect) to list a bridge\'s topics.'
  else if (snap.state === 'unsupported') status = snap.stateNote ?? 'This bridge does not list topics: it does not speak protocol 2.'
  else if (snap.state === 'reconnecting') status = `The bridge went away; trying again. ${snap.stateNote ?? ''}`.trim()
  else if (snap.state === 'ready') status = `Connected to ${shownAddress(wsUrl)}. ${plural(snap.channels.length, 'topic')} listed.`
  else status = `Connecting to ${shownAddress(wsUrl)}…`

  return (
    <>
      {/* The header goes on with the robot, simulator or sample while a recording is open here. Always in the page, so a screen reader says it when it fills. */}
      <p role="status" {...takesDrops} className={recording ? 'shrink-0 flex flex-wrap gap-x-1 px-4 py-1.5 border-b border-line bg-surface/80 text-sm text-ink-soft' : ''}>
        {recording && (
          <>
            <span className="max-w-full break-words">
              <strong className="font-semibold text-ink">Header and alerts:</strong> {headerSource} ·
            </span>{' '}
            <span>
              <strong className="font-semibold text-ink">Workbench:</strong> the recording
            </span>{' '}
            {/* its own item: a name that does not fit takes the next row, and only the name is cut */}
            <span className="max-w-full truncate" title={recording.name}>{recording.name}</span>
          </>
        )}
      </p>
      <main
        id="topics"
        tabIndex={-1}
        {...takesDrops}
        className={`flex-1 min-h-0 overflow-y-auto p-4 outline-none ${recording ? 'md:scroll-pt-24' : ''}`}
      >
        {recording && sampleBanner && <div className="-mx-4 -mt-4">{sampleBanner}</div>}
        <div className="mx-auto max-w-5xl flex flex-col gap-4 py-2">
          <div className="flex flex-wrap items-center gap-3">
            <Layers className="w-6 h-6 text-accent" aria-hidden="true" />
            <h1 className="text-xl font-semibold text-ink">Topic workbench</h1>
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                className="ml-auto inline-flex items-center gap-2 rounded-lg border border-line-bold bg-raised px-3 min-h-9 text-sm font-semibold text-ink hover:border-line-hot"
              >
                <ArrowLeft className="w-4 h-4" aria-hidden="true" />
                G1 monitor
              </button>
            )}
          </div>

          <div className="rounded-xl border border-line bg-surface/80 p-3 flex flex-col gap-2">
            <p role="status" className="text-sm text-ink-soft break-words">{status}</p>
            {late && <p role="status" className="text-sm text-warn-ink">The data reaches this page {late} late: the link or this computer cannot keep up. Stop a topic you do not need, first of all a large one.</p>}
            {needsReload && (
              <div className="p-3 rounded-lg bg-crit-soft/60 border border-crit-line/60 text-sm text-crit-ink">
                <PartNotLoaded text={needsReload} inWorkbench />
              </div>
            )}
            {rec.state.phase === 'opening' && <progress aria-label="Reading the recording" value={rec.state.fraction} max={1} className="w-full max-w-sm h-2" />}
            {recording?.warning && <p role="status" className="text-sm text-warn-ink">{recording.warning}</p>}
            <div className="flex flex-wrap items-center gap-2">
              <McapOpen onFile={openFile} label={recording ? 'Open another recording' : 'Open a recording'} />
              {!recording && (
                <button type="button" onClick={() => void trySample()} className="inline-flex items-center gap-2 rounded-lg border border-line-bold bg-raised px-3 min-h-9 text-sm font-semibold text-ink hover:border-line-hot">
                  <Play className="w-4 h-4" aria-hidden="true" />
                  Try a sample recording
                </button>
              )}
              {recording && (
                <button type="button" onClick={rec.close} className="inline-flex items-center gap-2 rounded-lg border border-line-bold bg-raised px-3 min-h-9 text-sm font-semibold text-ink hover:border-line-hot">
                  <X className="w-4 h-4" aria-hidden="true" />
                  Close the recording
                </button>
              )}
            </div>
            {!recording && (
              <p className="text-xs text-ink-muted">
                The sample to try is computed, not from a robot: 20 s of joint angles for the G1. All 29 joints can be linked to the 3D model; 9 of them move, 2 are held at a fixed angle and 18 stay at 0.
              </p>
            )}
            {sampleNote && <p role="status" className="text-sm text-warn-ink">{sampleNote}</p>}
            {snap.notes.length > 0 && (
              <ul aria-label={live ? 'Notes from the bridge' : 'Notes from the recording'} className="text-xs text-ink-muted list-disc pl-5">
                {snap.notes.map((n, i) => (
                  <li key={`${i}-${n}`}>{n}</li>
                ))}
              </ul>
            )}
          </div>

          {source && transport && <RecordingControls source={source} transport={transport} />}
          <LayoutMenu key={live ? 'bridge' : 'recording'} robotKey={robotKey} robotLabel={profile.name} capture={capture} apply={applySaved} onBuiltIn={onBack} />
          {live && <TopicEntry names={names} shown={snap.shown} connected={snap.state === 'ready'} onShow={showTopic} onHide={(t) => store.hide(t)} />}
          <FieldSearch channels={snap.channels} onPlot={plot} onInspect={inspect} />
          {note && <p role="status" className="text-sm text-warn-ink">{note}</p>}
          {snap.shown.length > 1 && (
            <label className="flex flex-wrap items-center gap-2 text-sm text-ink-soft">
              Inspect topic
              <select
                value={inspected ?? ''}
                onChange={(ev) => setPicked(ev.target.value)}
                className="rounded-md border border-line-bold bg-raised px-2 min-h-9 text-sm text-ink font-mono max-w-full"
              >
                {snap.shown.map((s) => (
                  <option key={s.topic} value={s.topic}>{s.topic}</option>
                ))}
              </select>
            </label>
          )}
          {inspected && (
            <Inspector
              key={live ? 'inspector-bridge' : 'inspector-recording'}
              topic={inspected}
              message={snap.latest.get(inspected)}
              plotted={plottedHere}
              onPlot={(path) => plotField(inspected, path)}
              recording={transport ? { startNs: transport.startNs, windowS } : undefined}
            />
          )}
          {snap.shown.length > 0 && (
            <TopicPlot
              store={active}
              plotted={snap.plotted}
              windowS={windowS}
              onWindow={setWindowS}
              opts={opts}
              onOpts={(next) => setView({ opts: next })}
              recording={transport ? { startS: Number(transport.startNs) / 1e9, endS: Number(transport.positionNs) / 1e9 } : undefined}
            />
          )}
          <MappingPanel
            key={profile.id}
            store={active}
            snap={snap}
            profile={profile}
            status={feed}
            quality={quality}
            canPose={canPose}
            onFilesDropped={takeFiles}
            positionNs={transport?.positionNs}
          />
          <TopicList
            channels={snap.channels}
            shown={snap.shown}
            live={live}
            delayMs={snap.delayMs}
            rclpy={rclpy}
            onShow={showTopic}
            onHide={(t) => active.hide(t)}
          />
        </div>
      </main>
    </>
  )
}
