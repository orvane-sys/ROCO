import { useRef } from 'react'
import { FileBox, Film, Layers, Network, Cpu } from 'lucide-react'

/** The accepted recording extension, here and in the workbench's own picker. */
export const RECORDING_ACCEPT = '.mcap'

interface StartScreenProps {
  onOpenImport: () => void
  onOpenRecording: (file: File) => void
  onOpenWorkbench: () => void
}

const card = 'rounded-xl border border-line bg-surface/80 p-3 flex flex-col gap-2'
const action =
  'inline-flex items-center gap-2 self-start rounded-lg border border-line-bold bg-raised px-3 min-h-9 text-sm font-semibold text-ink hover:border-line-hot'

/**
 * The four things a visitor can bring, each a real control with a name: a model file, a ROS 2 robot (planned, so it has no connect
 * button), a Unitree robot (the three cases below it) and a recording. It imports nothing of the workbench, so the page's first
 * load does not carry it: the recording picker only hands the file over.
 */
export function StartScreen({ onOpenImport, onOpenRecording, onOpenWorkbench }: StartScreenProps) {
  const picker = useRef<HTMLInputElement | null>(null)
  const toUnitree = () => {
    const h = document.getElementById('unitree-heading')
    h?.scrollIntoView({ block: 'start' })
    h?.focus()
  }
  return (
    <section aria-labelledby="start-heading" className="flex flex-col gap-3">
      <h2 id="start-heading" className="text-base font-semibold text-ink">What do you want to look at?</h2>
      <ul className="grid gap-3 sm:grid-cols-2">
        <li className={card}>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
            <FileBox className="w-4 h-4 text-info" aria-hidden="true" />A model file
          </h3>
          <p className="text-sm text-ink-soft">A URDF, xacro, MJCF or SDF, as a folder, a zip or a GitHub link. You see it in 3D, with a check of the model, and pose it by hand.</p>
          <button type="button" onClick={onOpenImport} className={action}>Import a model</button>
        </li>
        <li className={card} data-route="ros2">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
            <Network className="w-4 h-4 text-ink-muted" aria-hidden="true" />A ROS 2 robot
          </h3>
          <p className="text-sm text-ink-soft">
            <strong className="font-semibold text-ink">Planned.</strong> ROS 2 support is planned; this version monitors Unitree G1 over DDS. Next comes the bridge side of
            the topic protocol, which lists a robot's topics; nothing here connects to a ROS 2 graph yet.
          </p>
        </li>
        <li className={card}>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
            <Cpu className="w-4 h-4 text-accent" aria-hidden="true" />A Unitree robot
          </h3>
          <p className="text-sm text-ink-soft">The G1 monitor: the simulator, the real robot, or a recorded run. Three commands, shown below.</p>
          <button type="button" onClick={toUnitree} className={action}>Show the three ways</button>
        </li>
        <li className={card}>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
            <Film className="w-4 h-4 text-warn-ink" aria-hidden="true" />A recording
          </h3>
          <p className="text-sm text-ink-soft">An MCAP file (.mcap, zstd or lz4 or none). Its topics are listed here; the file stays on this PC and nothing is sent.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => picker.current?.click()} className={action}>Open a recording</button>
            <button type="button" onClick={onOpenWorkbench} className={action}>
              <Layers className="w-4 h-4" aria-hidden="true" />Topic workbench
            </button>
          </div>
          <input
            ref={picker}
            type="file"
            accept={RECORDING_ACCEPT}
            tabIndex={-1}
            aria-label="MCAP recording file"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (f) onOpenRecording(f)
            }}
          />
        </li>
      </ul>
    </section>
  )
}
