import { Component, useEffect, useRef, useState, useSyncExternalStore, type ErrorInfo, type ReactNode } from 'react'
import { AlertCircle, ArrowLeft } from 'lucide-react'
import { telemetryService } from '../services/telemetryStream'
import { useUiPrefs } from '../services/uiPrefs'
import { importedAssets } from '../utils/importedAssets'
import { PartLoadError, reloadNotes, reloadPlan, serverAnswers, type Feed } from '../utils/loadPart'
import { poseAllowed } from '../utils/manualPose'
import { Dialog } from './Dialog'

const feedNow = (): Feed => ({ wsUrl: telemetryService.getConfig().wsUrl, sample: telemetryService.isSample() })
/** The feed the page's address gives. Read as the page loads, before anyone can open Settings; `App.tsx` imports this file directly. */
const START = feedNow()

const BUTTON = 'px-3 py-2 rounded-lg bg-crit-ink text-crit-soft font-semibold hover:bg-crit-ink/85 transition-colors aria-disabled:cursor-wait'

const onStatus = (l: () => void) => telemetryService.subscribeStatus(l)
const onMonitor = (l: () => void) => telemetryService.subscribeMonitor(l)
const statusNow = () => telemetryService.getStatus()
const sourceNow = () => telemetryService.getMonitorState().hello?.source ?? null

/** What a reload would do right now, and the sentences that say so. The button and the text use the same result. */
function reloadNow(o: { inWorkbench: boolean; sound: boolean }) {
  const feed = feedNow()
  const { href, reenter } = reloadPlan(location.href, START, feed)
  return { href, notes: reloadNotes({ ...o, reenter, importedRobot: importedAssets.size > 0, live: !feed.sample && sourceNow() !== 'replay' }) }
}

interface PartNotLoadedProps {
  /** Why the part is missing: the message of a `PartLoadError`. */
  text: string
  /** The topic workbench is on screen, so a recording may be open there. */
  inWorkbench?: boolean
}

/**
 * A part of the page that could not be loaded: why, what a reload does, and the button for it. The button asks the page's server first: with
 * no answer from ROCO a reload would replace the live state and the alerts by the browser's error page, so then the page stays.
 */
export function PartNotLoaded({ text, inWorkbench = false }: PartNotLoadedProps) {
  const ui = useUiPrefs()
  const status = useSyncExternalStore(onStatus, statusNow)
  const source = useSyncExternalStore(onMonitor, sourceNow)
  const [step, setStep] = useState<'idle' | 'asking' | 'refused'>('idle')
  const question = useRef<AbortController | null>(null)
  useEffect(() => () => question.current?.abort(), [])

  const inputs = { inWorkbench, sound: ui.sound || ui.speech }
  // for the answer of the server, which may come after a change in Settings
  const latest = useRef(inputs)
  useEffect(() => {
    latest.current = inputs
  })
  const { notes } = reloadNow(inputs)
  // a ROS 2 bridge sends no robot state and no alerts
  const robotLive = !telemetryService.getMonitorState().topicsOnly && !poseAllowed({ status, source, sample: telemetryService.isSample() })

  const reload = async () => {
    if (step === 'asking') return
    const c = new AbortController()
    question.current = c
    setStep('asking')
    const answers = await serverAnswers(c.signal)
    if (c.signal.aborted) return // the message has left the screen
    if (!answers) return setStep('refused')
    const now = reloadNow(latest.current)
    // something changed since the click: show what a reload does now, and let the user decide again
    if (now.notes.join() !== notes.join()) return setStep('idle')
    if (now.href !== null) history.replaceState(history.state, '', now.href)
    location.reload()
  }

  return (
    <div className="flex flex-col gap-3 min-w-0 max-w-full break-words">
      <div role="alert" className="flex flex-col gap-1.5">
        <p>{text}</p>
        {notes.map((n) => (
          <p key={n}>{n}</p>
        ))}
      </div>
      <div>
        <button type="button" aria-disabled={step === 'asking'} onClick={() => void reload()} className={BUTTON}>
          {step === 'asking' ? 'Asking the server…' : 'Reload the page'}
        </button>
      </div>
      <div role="status">
        {step === 'refused' && (
          <>
            <p>The page's server still does not answer with ROCO, so this page was not reloaded.</p>
            <p>{robotLive ? "The robot's state and alerts go on here." : 'This page goes on as before.'}</p>
          </>
        )}
      </div>
    </div>
  )
}

interface ErrorBoundaryProps {
  /** Short name of the guarded panel, used in the fallback message. */
  label: string
  children: ReactNode
  /** Shows a button back to the G1 monitor, for a part that fills the page. */
  onBack?: () => void
  /** The guarded part is the page's main area with this id, so the message takes its place: the skip link points there. */
  mainId?: string
  /** The topic workbench is on screen (see `PartNotLoaded`). */
  inWorkbench?: boolean
  /** The guarded part is a dialog: the message is shown in one, closed by this. */
  onClose?: () => void
  /** Classes that give the message the guarded part's own place, for a part inside another one. Without it the message fills its parent. */
  place?: string
}

interface ErrorBoundaryState {
  error: Error | null
}

/** Keeps a crash in one panel (e.g. the WebGL twin), or a panel that cannot be loaded, from blanking the whole cockpit, E-stop included. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`ROCO: ${this.props.label} ${error instanceof PartLoadError ? 'could not be loaded' : 'crashed'}`, error, info.componentStack)
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    const { label, onBack, mainId, inWorkbench, onClose, place } = this.props
    const missing = error instanceof PartLoadError
    // centred with auto margins, not justify-center: that would cut off the top of a message taller than its place
    const message = (
      <div className={`${place ? 'flex-1 min-h-0' : 'w-full h-full min-h-[12.5rem]'} overflow-y-auto rounded-xl border border-crit-line/80 bg-crit-soft/60 p-4 flex flex-col text-crit-ink text-sm text-center`}>
        <div role={missing ? undefined : 'alert'} className="m-auto max-w-full flex flex-col items-center gap-3">
          <AlertCircle className="w-6 h-6 shrink-0 text-crit" aria-hidden="true" />
          {missing ? (
            <PartNotLoaded text={error.message} inWorkbench={inWorkbench} />
          ) : (
            <>
              <p className="max-w-full break-words">
                {label} failed to start: {error.message}
              </p>
              <button type="button" onClick={() => this.setState({ error: null })} className={BUTTON}>
                Try again
              </button>
            </>
          )}
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center gap-2 rounded-lg border border-line-bold bg-raised px-3 min-h-9 text-sm font-semibold text-ink hover:border-line-hot"
            >
              <ArrowLeft className="w-4 h-4" aria-hidden="true" />
              G1 monitor
            </button>
          )}
        </div>
      </div>
    )
    if (onClose) return <Dialog title={label} onClose={onClose}>{message}</Dialog>
    if (mainId)
      return (
        <main id={mainId} tabIndex={-1} className="flex-1 min-h-0 overflow-y-auto p-4 outline-none">
          {message}
        </main>
      )
    return place ? <div className={place}>{message}</div> : message
  }
}
