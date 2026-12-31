import { useId, useMemo, useRef, useState } from 'react'
import { Download, FolderInput, Save, Trash2, LayoutTemplate } from 'lucide-react'
import { LAYOUT_LIMITS, layoutToJson, loadLayouts, saveLayout, deleteLayout, validateLayout, type Layout, type LayoutStorage } from '../../topics/layouts'
import { downloadText, fileStamp } from '../../utils/download'

const BUILT_IN = ''

interface LayoutMenuProps {
  /** The robot the saved layouts belong to, and its name for the person (the profile name). */
  robotKey: string
  robotLabel: string
  /** The workbench as it is now, as a layout with this name. */
  capture: (name: string) => Layout
  /** Makes the workbench show a layout. Returns a sentence about what could not be done, or ''. */
  apply: (layout: Layout) => string
  /** Back to the G1 monitor (the built-in layout). Left out when the bridge has no G1 state to show there. */
  onBuiltIn?: () => void
}

function storage(): LayoutStorage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

const NO_STORAGE = 'This browser does not allow saving here, so layouts cannot be saved or listed. Export and import still work.'

const button = 'inline-flex items-center gap-2 rounded-lg border border-line-bold bg-raised px-3 min-h-9 text-sm font-semibold text-ink hover:border-line-hot disabled:opacity-50 disabled:hover:border-line-bold'

/**
 * Saved layouts of the topic workbench for the robot that is open: apply one, save the current view under a name, export one to a
 * file, import one from a file, delete one. The first choice is the built-in G1 monitor, which is the other surface. A layout is
 * kept in this browser only; an imported file is checked in full before anything is kept.
 */
export function LayoutMenu({ robotKey, robotLabel, capture, apply, onBuiltIn }: LayoutMenuProps) {
  const [version, setVersion] = useState(0)
  const [selected, setSelected] = useState(BUILT_IN)
  const [name, setName] = useState('')
  const [status, setStatus] = useState('')
  // the same sentence said twice is not announced twice by a screen reader, so every other one ends in a no-break space
  const [said, setSaid] = useState(0)
  const say = (text: string) => {
    setStatus(text)
    setSaid((n) => n + 1)
  }
  const file = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLSelectElement>(null)
  const headingId = useId()

  const store = storage()
  // read again only after a save, an import or a delete (`version`) or for another robot: the surface renders up to 30 times a second while data flows
  const { layouts, broken } = useMemo(() => {
    const s = storage()
    return s ? loadLayouts(s, robotKey) : { layouts: [] as Layout[], broken: false }
  }, [version, robotKey]) // oxlint-disable-line react-hooks/exhaustive-deps
  const current = layouts.find((l) => l.name === selected) ?? null
  const refresh = () => setVersion((v) => v + 1)

  const doApply = () => {
    if (selected === BUILT_IN) {
      onBuiltIn?.()
      return
    }
    // read again now: another tab may have deleted it since the list was made
    const now = store ? (loadLayouts(store, robotKey).layouts.find((l) => l.name === selected) ?? null) : null
    if (!now) {
      // the saved layout is gone: stay here and say so
      say(`${selected} is not saved any more.`)
      setSelected(BUILT_IN)
      refresh()
      return
    }
    const left = apply(now)
    say(`Applied ${now.name}.${left ? ` ${left}` : ''}`)
  }

  const doSave = () => {
    const n = name.trim()
    if (!n) {
      say('Type a name for the layout first.')
      return
    }
    if (!store) {
      say(NO_STORAGE)
      return
    }
    const r = saveLayout(store, capture(n))
    if (!r.ok) {
      say(r.message)
      return
    }
    setSelected(n)
    setName('')
    refresh()
    say(r.replaced ? `Replaced the saved layout ${n}.` : `Saved ${n}.`)
  }

  const doDelete = () => {
    if (!store || !current) return
    const r = deleteLayout(store, robotKey, current.name)
    if (!r.ok) {
      say(r.message)
      return
    }
    setSelected(BUILT_IN)
    refresh()
    // Delete is off for the built-in choice, so focus would fall to the page: put it on the list
    list.current?.focus()
    say(`Deleted ${current.name}.`)
  }

  const doExport = () => {
    if (!current) return
    const safe = current.name.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40) || 'layout'
    downloadText(`roco_layout_${safe}_${fileStamp()}.json`, layoutToJson(current), 'application/json')
    say(`Exported ${current.name} as a file.`)
  }

  const doImport = async (f: File | undefined) => {
    if (!f) return
    // the size is known before the file is read, so a huge file is never loaded
    if (f.size > LAYOUT_LIMITS.fileBytes) {
      say(`The file is larger than ${LAYOUT_LIMITS.fileBytes / 1024} kB, which is more than a layout needs.`)
      return
    }
    let text: string
    try {
      text = await f.text()
    } catch {
      say('The file could not be read.')
      return
    }
    const c = validateLayout(text, robotKey)
    if (!c.ok) {
      say(c.message)
      return
    }
    if (!store) {
      say(NO_STORAGE)
      return
    }
    const r = saveLayout(store, c.layout)
    if (!r.ok) {
      say(r.message)
      return
    }
    setSelected(c.layout.name)
    refresh()
    say(r.replaced ? `Imported ${c.layout.name}, replacing the saved one of that name.` : `Imported ${c.layout.name}.`)
  }

  const field = 'rounded-md border border-line-bold bg-raised px-2 min-h-9 text-sm text-ink min-w-0 max-w-full'
  return (
    <section aria-labelledby={headingId} className="rounded-xl border border-line bg-surface/80 p-3 flex flex-col gap-2">
      <h2 id={headingId} className="text-base font-semibold text-ink flex items-center gap-2">
        <LayoutTemplate className="w-4 h-4 text-accent" aria-hidden="true" />
        Layouts for {robotLabel}
      </h2>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-0 max-w-full items-center gap-2 text-sm text-ink-soft">
          Layout
          <select ref={list} value={selected} onChange={(ev) => setSelected(ev.target.value)} className={field}>
            <option value={BUILT_IN}>{onBuiltIn ? 'G1 monitor (built in)' : layouts.length ? 'Choose a layout' : 'None saved'}</option>
            {layouts.map((l) => (
              <option key={l.name} value={l.name}>{l.name}</option>
            ))}
          </select>
        </label>
        <button type="button" onClick={doApply} disabled={selected === BUILT_IN && !onBuiltIn} className={button}>Apply</button>
        <button type="button" onClick={doExport} disabled={!current} className={button}>
          <Download className="w-4 h-4" aria-hidden="true" />
          Export
        </button>
        <button type="button" onClick={() => file.current?.click()} className={button}>
          <FolderInput className="w-4 h-4" aria-hidden="true" />
          Import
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
        <button type="button" onClick={doDelete} disabled={!current} className={button}>
          <Trash2 className="w-4 h-4" aria-hidden="true" />
          Delete
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-0 max-w-full items-center gap-2 text-sm text-ink-soft">
          Layout name
          <input
            type="text"
            value={name}
            maxLength={LAYOUT_LIMITS.text}
            onChange={(ev) => setName(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter') doSave()
            }}
            className={`${field} w-56`}
          />
        </label>
        <button type="button" onClick={doSave} className={button}>
          <Save className="w-4 h-4" aria-hidden="true" />
          Save as…
        </button>
      </div>
      <p role="status" className="text-xs text-ink-muted min-h-4">
        {status ? status + (said % 2 ? '\u00A0' : '') : (broken ? 'The layouts saved in this browser could not be read, so none are listed and none can be saved.' : '')}
      </p>
    </section>
  )
}
