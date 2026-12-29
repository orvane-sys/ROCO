// Saved layouts of the topic workbench: which topics are shown (and how often), which fields are plotted (and how drawn), the plot
// window, which topic the inspector shows, and which topic moves the 3D model. A layout is kept in this browser (localStorage, per robot) and can be exported to,
// and imported from, a JSON file. Nothing here is sent anywhere, and a layout has no way to publish or command anything.
//
// An imported file is untrusted: it is checked in full (size, shape, every key, every string) before anything is kept, and the
// messages never repeat what the file said.
import { WIRE } from './wire'
import type { SeriesMode, SeriesOptions } from './series'
import { PLOT_WINDOWS } from '../config/plotSets'

export const LAYOUT_STORAGE_KEY = 'roco.layouts.v1'

export const LAYOUT_LIMITS = {
  /** Bytes of an imported file (and of a stored value). */
  fileBytes: 256 * 1024,
  panels: 24,
  /** Plotted fields in all (the plot holds 64). */
  fields: 64,
  /** Shown topics (the bridge takes 64 subscriptions). */
  shown: WIRE.subscriptions,
  text: 200,
  /** Layouts kept per robot. */
  perRobot: 20,
} as const

export interface LayoutField {
  topic: string
  path: string
  mode: SeriesMode
  degrees: boolean
}

export type Panel =
  | { kind: 'inspector'; topic: string }
  | { kind: 'plot'; window: number; fields: LayoutField[] }
  /** The topic whose joints move the 3D model. How they are matched is not here: that is the model's mapping (mapping.ts). */
  | { kind: 'model'; topic: string }

export interface LayoutShown {
  topic: string
  maxHz: number
}

export interface Layout {
  version: 1
  robotKey: string
  name: string
  panels: Panel[]
  shown: LayoutShown[]
}

export type Checked = { ok: true; layout: Layout } | { ok: false; message: string }

const MODES: readonly string[] = ['raw', 'rate', 'average']
const refuse = (message: string): { ok: false; message: string } => ({ ok: false, message })

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** true when `o` has exactly the keys `keys` (no more, none missing). */
export const hasKeys = (o: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(o)
  return own.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k))
}

/** A string a layout may hold: not empty, short, and with no angle bracket, so it can never be read as markup. */
export const goodText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= LAYOUT_LIMITS.text && !/[<>]/.test(v)

const BAD_TEXT = 'A name or topic in the layout is empty, too long, or holds an angle bracket.'

function checkField(v: unknown): LayoutField | string {
  if (!isObject(v) || !hasKeys(v, ['topic', 'path', 'mode', 'degrees'])) return 'A plotted field in the layout has missing or unknown keys.'
  if (!goodText(v.topic) || !goodText(v.path)) return BAD_TEXT
  if (typeof v.mode !== 'string' || !MODES.includes(v.mode)) return 'A plotted field has a mode that is not raw, rate or average.'
  if (typeof v.degrees !== 'boolean') return 'A plotted field has a degrees setting that is not true or false.'
  return { topic: v.topic, path: v.path, mode: v.mode as SeriesMode, degrees: v.degrees }
}

function checkPanel(v: unknown): { panel: Panel; fields: number } | string {
  if (!isObject(v)) return 'A panel in the layout is not an object.'
  if (v.kind === 'inspector' || v.kind === 'model') {
    if (!hasKeys(v, ['kind', 'topic'])) return 'A panel in the layout has missing or unknown keys.'
    if (!goodText(v.topic)) return BAD_TEXT
    return { panel: { kind: v.kind, topic: v.topic }, fields: 0 }
  }
  if (v.kind === 'plot') {
    if (!hasKeys(v, ['kind', 'window', 'fields'])) return 'A panel in the layout has missing or unknown keys.'
    if (typeof v.window !== 'number' || !(PLOT_WINDOWS as readonly number[]).includes(v.window)) return 'The plot window in the layout is not one of the windows the plot offers.'
    if (!Array.isArray(v.fields)) return 'The fields of a plot panel are not a list.'
    if (v.fields.length > LAYOUT_LIMITS.fields) return `A plot panel has more than ${LAYOUT_LIMITS.fields} fields.`
    const fields: LayoutField[] = []
    for (const f of v.fields) {
      const c = checkField(f)
      if (typeof c === 'string') return c
      fields.push(c)
    }
    return { panel: { kind: 'plot', window: v.window, fields }, fields: fields.length }
  }
  return 'A panel in the layout has a kind this version does not know.'
}

/** The layout object itself, without its size or JSON step (a stored layout is checked by this too). `robotKey`, when given, must match. */
export function checkLayoutObject(v: unknown, robotKey?: string): Checked {
  if (!isObject(v) || !hasKeys(v, ['version', 'robotKey', 'name', 'panels', 'shown'])) return refuse('This is not a ROCO layout: its keys are missing or unknown.')
  if (v.version !== 1) return refuse('This layout has a version this ROCO does not read.')
  if (!goodText(v.robotKey) || !goodText(v.name)) return refuse(BAD_TEXT)
  if (robotKey !== undefined && v.robotKey !== robotKey) return refuse('This layout is for another robot.')
  if (!Array.isArray(v.panels)) return refuse('The panels of the layout are not a list.')
  if (v.panels.length > LAYOUT_LIMITS.panels) return refuse(`The layout has more than ${LAYOUT_LIMITS.panels} panels.`)
  if (!Array.isArray(v.shown)) return refuse('The shown topics of the layout are not a list.')
  if (v.shown.length > LAYOUT_LIMITS.shown) return refuse(`The layout shows more than ${LAYOUT_LIMITS.shown} topics.`)

  const panels: Panel[] = []
  let fields = 0
  for (const p of v.panels) {
    const c = checkPanel(p)
    if (typeof c === 'string') return refuse(c)
    fields += c.fields
    if (fields > LAYOUT_LIMITS.fields) return refuse(`The layout plots more than ${LAYOUT_LIMITS.fields} fields in all.`)
    panels.push(c.panel)
  }
  const shown: LayoutShown[] = []
  const seen = new Set<string>()
  for (const s of v.shown) {
    if (!isObject(s) || !hasKeys(s, ['topic', 'maxHz'])) return refuse('A shown topic in the layout has missing or unknown keys.')
    if (!goodText(s.topic)) return refuse(BAD_TEXT)
    if (typeof s.maxHz !== 'number' || !Number.isFinite(s.maxHz) || s.maxHz < WIRE.minHz || s.maxHz > WIRE.maxHz) return refuse(`A shown topic has a rate outside ${WIRE.minHz} to ${WIRE.maxHz} Hz.`)
    if (seen.has(s.topic)) return refuse('The layout lists a topic twice.')
    seen.add(s.topic)
    shown.push({ topic: s.topic, maxHz: s.maxHz })
  }
  return { ok: true, layout: { version: 1, robotKey: v.robotKey, name: v.name, panels, shown } }
}

export const byteLength = (s: string): number => new TextEncoder().encode(s).length

/** Reads the text of a layout file. Checks the size first, so a huge file is never parsed. `robotKey`: the robot now open; a layout for another one is refused. */
export function validateLayout(text: string, robotKey?: string): Checked {
  if (typeof text !== 'string') return refuse('The file could not be read as text.')
  if (byteLength(text) > LAYOUT_LIMITS.fileBytes) return refuse(`The file is larger than ${LAYOUT_LIMITS.fileBytes / 1024} kB, which is more than a layout needs.`)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return refuse('The file is not valid JSON.')
  }
  return checkLayoutObject(parsed, robotKey)
}

export const layoutToJson = (layout: Layout): string => JSON.stringify(layout, null, 2)

// --- storage ------------------------------------------------------------------------------------------------------------------

/** What localStorage offers, and no more (so a check can use a plain object). */
export interface LayoutStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** A Map, so a robot key such as `__proto__` is only a key. */
type Stored = Map<string, Layout[]>

const UNREADABLE = 'The layouts saved in this browser could not be read, so nothing was changed. Clearing this site\'s data starts the list again.'
const WONT_STORE = 'The browser would not store the layout.'

/** The stored value as a whole, or null when it is not a good one (then it is neither read nor overwritten).  */
function readAll(storage: LayoutStorage): { stored: Stored; raw: string | null } | null {
  let raw: string | null
  try {
    raw = storage.getItem(LAYOUT_STORAGE_KEY)
  } catch {
    return null
  }
  if (raw === null || raw === '') return { stored: new Map(), raw: null }
  if (byteLength(raw) > LAYOUT_LIMITS.fileBytes * LAYOUT_LIMITS.perRobot) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isObject(parsed)) return null
  const stored: Stored = new Map()
  for (const [key, list] of Object.entries(parsed)) {
    if (!goodText(key) || !Array.isArray(list) || list.length > LAYOUT_LIMITS.perRobot) return null
    const out: Layout[] = []
    for (const item of list) {
      const c = checkLayoutObject(item, key)
      // two layouts of one name would give the menu two options for one key, and Apply and Delete would act on the first only
      if (!c.ok || out.some((o) => o.name === c.layout.name)) return null
      out.push(c.layout)
    }
    stored.set(key, out)
  }
  return { stored, raw }
}

/** The layouts saved for one robot. `broken`: the stored value is not readable, so none are listed and `saveLayout` will not write. */
export function loadLayouts(storage: LayoutStorage, robotKey: string): { layouts: Layout[]; broken: boolean } {
  const all = readAll(storage)
  if (!all) return { layouts: [], broken: true }
  return { layouts: all.stored.get(robotKey) ?? [], broken: false }
}

export type Saved = { ok: true; replaced: boolean } | { ok: false; message: string }

function write(storage: LayoutStorage, stored: Stored): string | null {
  try {
    const text = JSON.stringify(Object.fromEntries(stored))
    if (byteLength(text) > LAYOUT_LIMITS.fileBytes * LAYOUT_LIMITS.perRobot) return WONT_STORE
    storage.setItem(LAYOUT_STORAGE_KEY, text)
    return null
  } catch {
    return WONT_STORE
  }
}

/** Saves a layout under its name for its robot; the same name is replaced. Nothing is written when the stored value is unreadable or the layout is not good. */
export function saveLayout(storage: LayoutStorage, layout: Layout): Saved {
  const c = checkLayoutObject(layout)
  if (!c.ok) return c
  const all = readAll(storage)
  if (!all) return { ok: false, message: UNREADABLE }
  const list = (all.stored.get(c.layout.robotKey) ?? []).slice()
  const at = list.findIndex((l) => l.name === c.layout.name)
  if (at >= 0) list[at] = c.layout
  else if (list.length >= LAYOUT_LIMITS.perRobot) return { ok: false, message: `${LAYOUT_LIMITS.perRobot} layouts are saved for this robot already. Delete one to save another.` }
  else list.push(c.layout)
  const failed = write(storage, new Map(all.stored).set(c.layout.robotKey, list))
  return failed ? { ok: false, message: failed } : { ok: true, replaced: at >= 0 }
}

export function deleteLayout(storage: LayoutStorage, robotKey: string, name: string): Saved {
  const all = readAll(storage)
  if (!all) return { ok: false, message: UNREADABLE }
  const list = all.stored.get(robotKey) ?? []
  const at = list.findIndex((l) => l.name === name)
  if (at < 0) return { ok: false, message: 'That layout is not saved any more.' }
  const next = new Map(all.stored).set(robotKey, list.filter((_, i) => i !== at))
  const failed = write(storage, next)
  return failed ? { ok: false, message: failed } : { ok: true, replaced: false }
}

// --- from and to the workbench -----------------------------------------------------------------------------------------------

/** What the workbench is showing now. */
export interface WorkbenchState {
  shown: LayoutShown[]
  plotted: { topic: string; path: string }[]
  windowS: number
  /** The options of each plotted field, by `topic|path`; a field with none is drawn raw. */
  opts: Record<string, SeriesOptions>
  inspected: string | null
  /** The topic whose joints move the 3D model. */
  jointTopic: string | null
}

/** A field with no options of its own is drawn as the plot draws it (raw; in degrees when the field is an angle): `fallback` gives that. */
export function layoutFromState(state: WorkbenchState, robotKey: string, name: string, fallback: (path: string) => SeriesOptions): Layout {
  const panels: Panel[] = []
  if (state.inspected) panels.push({ kind: 'inspector', topic: state.inspected })
  if (state.plotted.length > 0) {
    panels.push({
      kind: 'plot',
      window: state.windowS,
      fields: state.plotted.map((p) => {
        const o = state.opts[`${p.topic}|${p.path}`] ?? fallback(p.path)
        return { topic: p.topic, path: p.path, mode: o.mode, degrees: o.degrees }
      }),
    })
  }
  if (state.jointTopic) panels.push({ kind: 'model', topic: state.jointTopic })
  return { version: 1, robotKey, name, panels, shown: state.shown.map((s) => ({ topic: s.topic, maxHz: s.maxHz })) }
}

/** What a layout asks of the workbench. */
export interface Wanted {
  /** Shown topics: the layout's list, then any topic only a panel names (at the default rate). */
  shown: LayoutShown[]
  fields: LayoutField[]
  windowS: number | null
  inspect: string | null
  model: string | null
}

export function stateFromLayout(layout: Layout): Wanted {
  const shown = layout.shown.map((s) => ({ ...s }))
  const has = new Set(shown.map((s) => s.topic))
  const add = (topic: string) => {
    if (has.has(topic) || shown.length >= LAYOUT_LIMITS.shown) return
    has.add(topic)
    shown.push({ topic, maxHz: WIRE.defaultHz })
  }
  const fields: LayoutField[] = []
  let windowS: number | null = null
  let inspect: string | null = null
  let model: string | null = null
  for (const p of layout.panels) {
    if (p.kind === 'inspector') {
      add(p.topic)
      inspect ??= p.topic
    } else if (p.kind === 'model') {
      add(p.topic)
      model ??= p.topic
    } else if (p.kind === 'plot') {
      windowS ??= p.window
      for (const f of p.fields) {
        add(f.topic)
        if (!fields.some((x) => x.topic === f.topic && x.path === f.path)) fields.push({ ...f })
      }
    }
  }
  return { shown, fields, windowS, inspect, model }
}

/** The few calls applying a layout makes on the store. */
export interface LayoutTarget {
  /** The state now (not a snapshot up to NOTIFY_EVERY_MS old). */
  liveState(): { shown: LayoutShown[]; plotted: { topic: string; path: string }[] }
  show(topic: string, maxHz?: number): void
  hide(topic: string): void
  plot(topic: string, path: string): boolean
  unplot(topic: string, path: string): void
}

export interface Applied {
  windowS: number | null
  inspect: string | null
  /** The topic that moves the 3D model; null when the layout names none, or one past the cap of shown topics. */
  model: string | null
  opts: Record<string, SeriesOptions>
  /** Fields that could not be plotted (the plot is full). */
  notPlotted: number
}

/**
 * Makes the workbench show what the layout says, changing as little as it can: a topic that is shown already and is in the layout
 * is not touched (so its subscription, its newest value and its plots' points stay), only the ones the layout does not name go,
 * and only the ones it names that are not there yet are added.
 */
export function applyLayout(target: LayoutTarget, layout: Layout): Applied {
  const want = stateFromLayout(layout)
  const wantTopic = new Set(want.shown.map((s) => s.topic))
  const wantField = new Set(want.fields.map((f) => `${f.topic}|${f.path}`))
  const now = target.liveState()
  for (const p of now.plotted) if (wantTopic.has(p.topic) && !wantField.has(`${p.topic}|${p.path}`)) target.unplot(p.topic, p.path)
  for (const s of now.shown) if (!wantTopic.has(s.topic)) target.hide(s.topic)
  const rateNow = new Map(now.shown.map((s) => [s.topic, s.maxHz]))
  // a topic that is shown already keeps its subscription unless the layout asks for another rate (then only that topic is resubscribed)
  for (const s of want.shown) if (rateNow.get(s.topic) !== s.maxHz) target.show(s.topic, s.maxHz)
  const plotted = new Set(now.plotted.map((p) => `${p.topic}|${p.path}`))
  const opts: Record<string, SeriesOptions> = {}
  let notPlotted = 0
  for (const f of want.fields) {
    const key = `${f.topic}|${f.path}`
    // a field of a topic past the cap of shown topics would be listed by the store but never subscribed
    if (!wantTopic.has(f.topic)) {
      notPlotted++
      continue
    }
    if (!plotted.has(key) && !target.plot(f.topic, f.path)) {
      notPlotted++
      continue
    }
    opts[key] = { mode: f.mode, degrees: f.degrees }
  }
  return { windowS: want.windowS, inspect: want.inspect, model: want.model !== null && wantTopic.has(want.model) ? want.model : null, opts, notPlotted }
}
