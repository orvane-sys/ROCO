// check-layout, section 7c: the line above the workbench while a recording is open. The header and the alerts go on describing the robot,
// simulator, replay or sample ROCO is connected to, and the line says so. The header itself must be the same with and without a recording.
// Every check of the line starts with "the line"; the others are about the page around it and do not need the line.
import { on, textSize } from './lib-missing-parts.mjs'
import { playable, sleep } from './lib-topics-ui.mjs'

const LONG = 'a_long_name_for_a_recording_of_the_robot_walking_through_the_whole_lab_and_back_again_2026_12_26.mcap'
const says = (source, file = 'walk.mcap') => `Header and alerts: ${source} · Workbench: the recording ${file}`

/**
 * What the page shows of the line, or `line: null`. `whole` and `start` look at every letter: on screen, not cut off by a box round it,
 * nothing over it. `whole` is everything before the file's name, `start` the first three letters of that name.
 */
const look = (page, file = 'walk.mcap') =>
  page.evaluate((file) => {
    const main = document.getElementById('topics')
    const before = main?.previousElementSibling
    const waiting = Boolean(before?.matches('p[role=status]')) && before.textContent === ''
    const lines = [...document.querySelectorAll('p')].filter((p) => p.textContent.includes('Header and alerts:'))
    if (lines.length === 0) return { line: null, waiting }
    const line = lines[0]
    const box = line.getBoundingClientRect()
    const letters = []
    const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
    for (let node = walk.nextNode(); node; node = walk.nextNode()) for (let i = 0; i < node.length; i++) letters.push([node, i])
    let dots = true
    const seen = ([node, i]) => {
      if (!node.data[i].trim()) return true
      const range = document.createRange()
      range.setStart(node, i)
      range.setEnd(node, i + 1)
      const r = range.getBoundingClientRect()
      if (r.left < -0.5 || r.right > innerWidth + 0.5 || r.top < 0 || r.bottom > innerHeight) return false
      for (let e = node.parentElement; e; e = e.parentElement) {
        const b = e.getBoundingClientRect()
        const style = getComputedStyle(e)
        if (style.overflowX !== 'visible' && (r.left < b.left - 0.5 || r.right > b.right + 0.5)) {
          dots = dots && style.textOverflow === 'ellipsis'
          return false
        }
        if (e === line) break
      }
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return top !== null && line.contains(top)
    }
    const at = line.textContent.indexOf(file)
    const name = letters.slice(at, at + file.length).map(seen)
    return {
      line: line.innerText.replace(/\s+/g, ' ').trim(),
      waiting,
      count: lines.length,
      spoken: line.getAttribute('role') === 'status',
      above: before === line && box.bottom <= main.getBoundingClientRect().top + 0.5,
      whole: at > 0 && letters.slice(0, at).every(seen),
      start: name.slice(0, 3).every(Boolean),
      cut: name.includes(false),
      dots,
      title: [line, ...line.querySelectorAll('[title]')].some((e) => (e.getAttribute('title') ?? '').includes(file)),
    }
  }, file)

/** Waits a moment for the line to say `text` (null: for no line) and gives what the page shows then. */
async function lineIs(page, text, file, timeout = 2500) {
  const until = Date.now() + timeout
  for (;;) {
    const seen = await look(page, file)
    if (seen.line === text || Date.now() > until) return seen
    await sleep(50)
  }
}
const got = (seen) => (seen.line === null ? 'no line' : `"${seen.line}"`)

async function openRecording(rig, name) {
  await rig.chooseRecording(name)
  await rig.button('Close the recording').waitFor()
}
const alertButton = (page) => page.locator('header').getByRole('group', { name: 'Robot state and alert status' }).getByRole('button')

/** 7c.1: each thing ROCO can be connected to, and nothing: the exact text, and no line without a recording. */
export async function headerSourceCases({ browser, url, check }) {
  const replay = { store: 'check', file: 'run_12.csv', notes: [] }
  for (const [at, source, options] of [
    ['robot', 'the robot', {}],
    ['simulator', 'the simulator', { feed: { source: 'sim', iface: 'lo' }, word: 'SIM' }],
    ['replay', 'the replay run_12.csv', { feed: { source: 'replay', replay }, word: 'REPLAY' }],
    ['G1 sample', 'the G1 sample recording', { query: '?demo=1', word: 'SAMPLE' }],
    ['no bridge', 'the bridge connection', { unplugged: true, word: 'OFFLINE' }],
  ]) {
    await on(browser, url, check, `7c, ${at}`, options, async (rig, ok) => {
      const { page } = rig
      await rig.live()
      ok((await look(page)).line === null, 'no line before the workbench is open')
      await rig.openWorkbench()
      ok(await rig.workbenchShows(), 'the workbench opens')
      const empty = await look(page)
      ok(empty.line === null, `no line before a recording is open (${got(empty)})`)
      ok(empty.waiting, 'the line has its empty place above the workbench before a recording is open, so that a screen reader says it when it comes')
      await openRecording(rig)
      const open = await lineIs(page, says(source))
      ok(open.line === says(source), `the line says "${says(source)}" (${got(open)})`)
      ok(open.count === 1 && open.spoken && open.above, `the line is there once, as a status, directly above the workbench and outside it (${got(open)})`)
      await rig.live()
      await rig.button('Close the recording').click()
      await rig.button('Close the recording').waitFor({ state: 'detached' })
      const closed = await lineIs(page, null)
      ok(closed.line === null, `no line after the recording is closed (${got(closed)})`)
      await openRecording(rig)
      const again = await lineIs(page, says(source))
      ok(again.line === says(source), `the line is back with the next recording (${got(again)})`)
      await page.locator('#topics').getByRole('button', { name: 'G1 monitor', exact: true }).click()
      await page.locator('#topics').waitFor({ state: 'detached' })
      const left = await lineIs(page, null)
      ok(left.line === null, `no line once the workbench is left (${got(left)})`)
    })
  }
}

/** 7c.2: a live robot. A recording changes nothing in the header or in what is announced, and the header still shows an alert and a lost link at once. */
export async function headerSourceLiveCases({ browser, url, check }) {
  await on(browser, url, check, '7c, live robot, with and without a recording', {}, async (rig, ok) => {
    const { page } = rig
    await rig.openWorkbench()
    ok(await rig.workbenchShows(), 'the workbench opens')
    await page.evaluate(() => {
      window.__heard = []
      for (const el of document.querySelectorAll('div.sr-only[aria-live][aria-atomic=true]')) new MutationObserver(() => el.textContent && window.__heard.push(`${el.getAttribute('role')}: ${el.textContent}`)).observe(el, { childList: true, characterData: true, subtree: true })
    })
    /** One alert that comes and goes, then another controller state and back: what the header's alert button said, and all that was announced. */
    const round = async () => {
      await page.evaluate(() => void (window.__heard = []))
      const heard = (n) => page.waitForFunction((n) => window.__heard.length >= n, n).catch(() => {})
      const buttons = [await alertButton(page).getAttribute('aria-label')]
      rig.alert = true
      await alertButton(page).and(page.getByRole('button', { name: /^1 critical/ })).waitFor()
      buttons.push(await alertButton(page).getAttribute('aria-label'))
      await heard(1)
      rig.alert = false
      await page.locator('header').getByRole('button', { name: /critical/ }).waitFor({ state: 'detached' })
      rig.state = 'Mimic_Dance_102'
      await heard(2)
      rig.state = 'Velocity'
      await heard(3)
      await sleep(1500) // one too many would come now
      return { buttons: buttons.join(' | '), heard: await page.evaluate(() => window.__heard) }
    }
    const without = await round()
    ok(without.heard.length === 3, `without a recording: one alert and two states are announced (${without.heard.join(' | ')})`)
    await openRecording(rig)
    const seen = await lineIs(page, says('the robot'))
    ok(seen.line === says('the robot'), `the line is there while the header is compared (${got(seen)})`)
    const during = await round()
    ok(during.buttons === without.buttons, `the alert button says the same with a recording (${during.buttons}; without: ${without.buttons})`)
    ok(during.heard.join() === without.heard.join(), `the same is announced with a recording (${during.heard.join(' | ')}; without: ${without.heard.join(' | ')})`)
  })

  await on(browser, url, check, '7c, live robot, recording open, link lost', {}, async (rig, ok) => {
    const { page } = rig
    const word = (text, timeout) => page.locator('header').getByText(text, { exact: true }).waitFor({ timeout }).then(() => true, () => false)
    await rig.openWorkbench()
    await openRecording(rig)
    ok(await rig.reaches(), "the robot's new state and a new alert reach the header")
    const live = await lineIs(page, says('the robot'))
    ok(live.line === says('the robot'), `the line names the robot (${got(live)})`)
    rig.unplug()
    ok(await word('OFFLINE', 1000), 'the header says OFFLINE within 1 s')
    const lost = await look(page) // the page tries again after 3 s, and only then forgets which bridge it had
    ok(lost.line === says('the robot'), `the line still names the robot right after the link is lost (${got(lost)})`)
    ok(await page.locator('header').getByRole('group', { name: 'Robot state and alert status' }).waitFor({ state: 'detached' }).then(() => true, () => false), 'after the first retry the header shows no robot state any more')
    const down = await lineIs(page, says('the bridge connection'))
    ok(down.line === says('the bridge connection'), `the line says "the bridge connection" once the page has tried again (${got(down)})`)
    ok(await word('OFFLINE', 1000), 'the header still says OFFLINE')
    ok(await rig.button('Close the recording').isVisible(), 'the recording stays open while the link is down')
    rig.unplugged = false
    ok(await word('ROBOT', 8000), 'the header says ROBOT again when the bridge is back')
    const back = await lineIs(page, says('the robot'))
    ok(back.line === says('the robot'), `the line names the robot again (${got(back)})`)
    ok(await rig.reaches(), "the robot's new state and a new alert reach the header again")
  })

  await on(browser, url, check, '7c, file dropped on the line', {}, async (rig, ok) => {
    const { page } = rig
    await rig.openWorkbench()
    await openRecording(rig)
    /** Drops a file on the middle of the line; false when the page does not take it, and Chrome would open the file itself. */
    const drop = async (name, bytes) =>
      page.evaluate(
        ([name, b64]) => {
          const box = document.getElementById('topics').previousElementSibling.getBoundingClientRect()
          const at = document.elementFromPoint(box.left + 40, box.top + box.height / 2)
          const dt = new DataTransfer()
          dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name))
          return ['dragover', 'drop'].map((type) => !at.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }))).every(Boolean)
        },
        [name, Buffer.from(bytes).toString('base64')]
      )
    ok(await drop('second.mcap', await playable()), 'the line takes a dropped recording')
    const second = await lineIs(page, says('the robot', 'second.mcap'), 'second.mcap')
    ok(second.line === says('the robot', 'second.mcap'), `the line names the dropped recording, which is open now (${got(second)})`)
    ok(await drop('box.urdf', '<robot name="box"><link name="base"/></robot>'), 'the line takes a dropped robot file')
    ok(await page.getByRole('dialog').waitFor({ timeout: 2500 }).then(() => true, () => false), 'the line hands a robot file to the import dialog, as the workbench does')
  })
}

/** 7c.3: four widths, text at 100 and 130 %, long names: the header keeps its height, the line can be read and stays when the workbench scrolls. */
export async function headerSourceSizeCases({ browser, url, check }) {
  const replay = { store: 'check', file: 'a_replay_with_a_long_name_of_its_own_2026_12_26.csv', notes: [] }
  for (const [at, source, file, options] of [
    ['robot', 'the robot', 'walk.mcap', {}],
    ['robot, long name', 'the robot', LONG, {}],
    ['replay, both names long', `the replay ${replay.file}`, LONG, { feed: { source: 'replay', replay }, word: 'REPLAY' }],
  ]) {
    await on(browser, url, check, `7c, ${at}`, options, async (rig, ok) => {
      const { page } = rig
      await rig.openWorkbench()
      ok(await rig.workbenchShows(), 'the workbench opens')
      const each = async (run) => {
        for (const width of [320, 640, 1024, 1600]) {
          await page.setViewportSize({ width, height: 800 })
          for (const percent of [100, 130]) {
            await textSize(page, percent)
            await run(`${width} px, text at ${percent} %`, width)
          }
        }
      }
      const height = () => page.evaluate(() => document.querySelector('header').getBoundingClientRect().height)
      const without = {}
      await each(async (size) => (without[size] = await height()))
      await openRecording(rig, file)
      await each(async (size, width) => {
        const now = await height()
        ok(Math.abs(now - without[size]) < 0.5, `${size}: the header is as high as without a recording (${now}, without ${without[size]})`)
        const scrolled = await page.evaluate(() => {
          const main = document.getElementById('topics')
          main.scrollTop = main.scrollHeight
          return { by: main.scrollTop, sideways: document.documentElement.scrollWidth > innerWidth || main.scrollWidth > main.clientWidth }
        })
        ok(scrolled.by > 0, `${size}: the workbench scrolls (${scrolled.by} px)`)
        ok(!scrolled.sideways, `${size}: no sideways scroll`)
        const seen = await look(page, file)
        ok(seen.line === says(source, file) && seen.above, `the line, ${size}: above the workbench after scrolling to the end (${got(seen)})`)
        ok(seen.whole && seen.start, `the line, ${size}: all but the end of the file's name can be read (${got(seen)})`)
        ok(seen.line !== null && (!seen.cut || (seen.dots && seen.title)), `the line, ${size}: a name that is cut ends in dots and is whole in the tooltip (${got(seen)})`)
        if (file === LONG && width === 320) ok(seen.cut, `the line, ${size}: the long name is cut (${got(seen)})`)
      })
    })
  }
}
