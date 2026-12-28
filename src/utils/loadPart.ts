// Parts of the page that load later: what to say when one cannot be loaded, and what a reload would do. After an update of ROCO the
// files of the old version are gone, so a page left open cannot load the parts it has not used yet.
//
// This file imports nothing from the page (no telemetryStream, no importedAssets): scripts/check-topics.mjs loads it in Node, where
// those would open a socket. What it needs comes in as arguments.

/** Why a part could not be loaded: a newer ROCO is served, its server did not answer (or with an error), or neither can be shown. */
export type LoadFailure = 'updated' | 'unreachable' | 'same'

/** A part of the page could not be loaded. `message` is for the user. */
export class PartLoadError extends Error {
  readonly name = 'PartLoadError'
}

const ANSWER_MS = 5000

/** Is this the page of ROCO, and not that of a login portal or another server? */
export const readsAsRoco = (html: string): boolean => /<div\b[^>]*\bid="root"/.test(html)

/** Does `html` start ROCO from another file than `entry`, the one this page was started from? Only file names are compared. */
export function readsAsUpdate(html: string, entry: string): boolean {
  if (!entry || !readsAsRoco(html)) return false
  const served = /<script\b[^>]*\bsrc="(?:[^"]*\/)?assets\/(index-[\w-]+\.js)"/.exec(html)?.[1]
  return served !== undefined && served !== entry
}

/** The page as its server has it now; null when the server cannot be reached or answers with an error. The query is left out: it can hold a token. */
async function servedPage(): Promise<string | null> {
  try {
    const r = await fetch(location.origin + location.pathname, { cache: 'no-store', signal: AbortSignal.timeout(ANSWER_MS) })
    return r.ok ? await r.text() : null
  } catch {
    return null
  }
}

/**
 * Would a reload bring ROCO back? If not, it would replace this page, and the robot's state on it, with the browser's error page.
 * `signal` cancels the question: the answer is then false. The request itself runs out on its own, because joining two signals
 * (AbortSignal.any) needs newer browsers than the build is made for.
 */
export async function serverAnswers(signal?: AbortSignal): Promise<boolean> {
  const html = await servedPage()
  return html !== null && !signal?.aborted && readsAsRoco(html)
}

export async function whyNotLoaded(): Promise<LoadFailure> {
  const entry = document.querySelector('script[type=module][src]')?.getAttribute('src')?.split('/').pop() ?? ''
  const html = await servedPage()
  if (html === null) return 'unreachable'
  return readsAsUpdate(html, entry) ? 'updated' : 'same'
}

/** What the user reads. An update is only claimed when the server showed one. */
export function partText(why: LoadFailure, detail = ''): string {
  if (why === 'updated') return 'ROCO was updated since this page was opened. Reload the page to use this part.'
  if (why === 'unreachable')
    return 'This part of ROCO could not be loaded: its server could not be reached or returned an error. Check the connection, then reload the page.'
  return `This part of ROCO could not be loaded${detail ? ` (${detail})` : ''}. Reload the page to try again.`
}

/** Loads a part of the page. A failure becomes a `PartLoadError` that says why. */
export async function loadPart<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load()
  } catch (e) {
    console.error('ROCO: a part of the page could not be loaded', e)
    throw new PartLoadError(partText(await whyNotLoaded(), e instanceof Error ? e.message : ''), { cause: e })
  }
}

/** A worker whose file cannot be loaded gives an error event without a message; a script that throws gives one with a message. */
export const workerFailure = (e: Event): 'missing' | 'crashed' => ((e as Partial<ErrorEvent>).message ? 'crashed' : 'missing')

/** What the page shows: a bridge's address, or the sample recording in its place. */
export interface Feed {
  wsUrl: string
  sample: boolean
}

/** The address without anything that can hold a secret; null when it has more than a scheme, host and port, or cannot be read. */
function plainAddress(wsUrl: string): string | null {
  let u: URL
  try {
    u = new URL(wsUrl)
  } catch {
    return null
  }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null
  if (u.username || u.password || u.search || u.hash || u.pathname !== '/') return null
  return `${u.protocol}//${u.host}`
}

/**
 * How a reload of the page at `href` comes back to the feed shown `now`; `start` is the feed the page opened with, which is what its
 * address gives. `href`: the address to change to first, null to leave it. `reenter`: the bridge's address may hold a secret, so it is
 * not put in the page's address and has to be typed again.
 */
export function reloadPlan(href: string, start: Feed, now: Feed): { href: string | null; reenter: boolean } {
  if (now.sample ? start.sample : !start.sample && start.wsUrl === now.wsUrl) return { href: null, reenter: false }
  const page = new URL(href)
  if (now.sample) page.searchParams.set('demo', '1')
  else {
    const address = plainAddress(now.wsUrl)
    if (address === null) return { href: null, reenter: true }
    page.searchParams.set('ws', address)
    page.searchParams.delete('demo')
  }
  return { href: page.href, reenter: false }
}

/** What a reload costs, said before the click: only the sentences that apply. */
export function reloadNotes(o: { reenter: boolean; importedRobot: boolean; sound: boolean; inWorkbench: boolean; live: boolean }): string[] {
  return [
    ...(o.reenter ? ['Enter the bridge address again in Settings after the reload. Until then this page may show another robot or the sample.'] : []),
    ...(o.importedRobot ? ['Import your robot again after the reload.'] : []),
    ...(o.sound ? ['Alert sound may need a click on the page after the reload.'] : []),
    ...(o.inWorkbench ? ['An open recording has to be opened again after the reload.'] : []),
    o.live ? 'Marks and guided-check ticks are kept.' : 'Marks and guided-check ticks made here are lost.',
  ]
}
