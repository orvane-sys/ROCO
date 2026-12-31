import { useId, useMemo, useState } from 'react'
import type { ShownTopic } from '../../topics/topicStore'

interface TopicEntryProps {
  /** Every name the bridge advertises now. */
  names: string[]
  /** What is shown, including names that have no publisher yet. */
  shown: ShownTopic[]
  /** The bridge is there and has given its list. Without it no topic is listed, whatever its name. */
  connected: boolean
  onShow: (topic: string) => void
  onHide: (topic: string) => void
}

const MAX_OPTIONS = 8
const REASONS = 'a typo in the name, a namespace (for example /robot1/…), a different DDS domain, a QoS the bridge cannot match, or the bridge running on another machine'

/**
 * Type a topic name to show it. The box suggests the advertised names; a name that is not advertised is kept in a wanted list and
 * subscribed by itself when a publisher appears. It only asks to read: there is nothing here that publishes.
 */
export function TopicEntry({ names, shown, connected, onShow, onHide }: TopicEntryProps) {
  const [value, setValue] = useState('')
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const listId = useId()
  const hintId = useId()
  const typed = value.trim()

  const options = useMemo(() => {
    const q = typed.toLowerCase()
    if (!q) return []
    return names.filter((n) => n.toLowerCase().includes(q)).slice(0, MAX_OPTIONS)
  }, [names, typed])
  const waiting = shown.filter((s) => s.gone)
  const expanded = open && options.length > 0

  const commit = (topic: string) => {
    const name = topic.trim()
    if (!name) return
    onShow(name)
    setValue('')
    setOpen(false)
    setActive(-1)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setOpen(true)
      setActive((a) => Math.min(options.length - 1, a + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((a) => Math.max(-1, a - 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      commit(expanded && active >= 0 ? options[active] : typed)
    } else if (e.key === 'Escape' && open) {
      e.stopPropagation()
      setOpen(false)
    }
  }

  return (
    <section aria-labelledby="topic-entry-heading" className="rounded-xl border border-line bg-surface/80 p-3 flex flex-col gap-2">
      <h2 id="topic-entry-heading" className="text-base font-semibold text-ink">Show a topic by name</h2>
      <div className="flex flex-wrap items-start gap-2">
        <div className="relative flex-1 min-w-[12rem] max-w-md">
          <input
            id="topic-entry"
            type="text"
            role="combobox"
            aria-expanded={expanded}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={expanded && active >= 0 ? `${listId}-${active}` : undefined}
            aria-describedby={hintId}
            aria-label="Topic name"
            autoComplete="off"
            spellCheck={false}
            placeholder="/joint_states"
            value={value}
            onChange={(e) => {
              setValue(e.target.value)
              setOpen(true)
              setActive(-1)
            }}
            onKeyDown={onKeyDown}
            onBlur={() => setOpen(false)}
            className="w-full bg-surface border border-line-strong rounded-lg px-3 py-1.5 font-mono text-sm text-ink placeholder-ink-muted focus:border-accent focus:outline-none"
          />
          <ul id={listId} role="listbox" aria-label="Advertised topics" hidden={!expanded} className="absolute z-20 mt-1 w-full max-h-60 overflow-y-auto rounded-lg border border-line-bold bg-raised shadow-lg">
            {options.map((n, i) => (
              <li
                key={n}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                onMouseDown={(e) => {
                  e.preventDefault()
                  commit(n)
                }}
                className={`px-3 py-1.5 font-mono text-sm cursor-pointer break-all ${i === active ? 'bg-accent-soft text-ink' : 'text-ink hover:bg-sunken'}`}
              >
                {n}
              </li>
            ))}
          </ul>
        </div>
        <button
          type="button"
          onClick={() => commit(typed)}
          disabled={!typed}
          className="rounded-lg border border-line-bold bg-raised px-3 min-h-9 text-sm font-semibold text-ink hover:border-line-hot disabled:opacity-60"
        >
          Show topic
        </button>
      </div>
      <p id={hintId} className="text-xs text-ink-muted">A name the bridge does not list yet is kept and shown as soon as it appears. Nothing here publishes or commands the robot.</p>

      {waiting.length > 0 && (
        <ul aria-label={connected ? 'Topics waiting for a publisher' : 'Topics waiting for the bridge'} className="flex flex-col gap-1.5">
          {waiting.map((s) => (
            <li key={s.topic} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-warn-line/60 bg-warn-soft/40 px-3 py-1.5 text-sm">
              <span className="font-mono text-ink break-all">{s.topic}</span>
              <span className="text-warn-ink font-semibold">{connected ? 'Waiting for a publisher' : 'Waiting for the bridge'}</span>
              <button type="button" onClick={() => onHide(s.topic)} aria-label={`Stop waiting for ${s.topic}`} className="ml-auto rounded-md border border-line-bold bg-raised px-2 min-h-8 text-xs font-semibold text-ink hover:border-line-hot">
                Stop waiting
              </button>
              <p className="basis-full text-xs text-ink-soft">{connected ? `The bridge does not list it. Usual reasons: ${REASONS}.` : 'No bridge lists topics to this page now. The topic is shown again when one does.'}</p>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
