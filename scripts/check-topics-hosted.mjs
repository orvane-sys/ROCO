// The hosted build (the GitHub Pages site) must never open a socket on its own. Builds the page with VITE_HOSTED=1 into a scratch folder,
// serves it and counts the WebSockets the page opens: none with the topic workbench open, and some when the
// address carries ?ws= (the one case that is allowed). Run after `npm run build` (the fixtures read dist/). Needs Chrome.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PAGE_READY_MS, startBrowser, tally } from './lib-browser.mjs'
import { BRIDGE, fixtures, newBridge } from './lib-topics-ui.mjs'
import { attachRoute } from './lib-fake-v2.mjs'

const out = mkdtempSync(join(tmpdir(), 'roco-hosted-'))
const { check, finish } = tally()
let ctx
try {
  execFileSync('npx', ['vite', 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'error'], { env: { ...process.env, VITE_HOSTED: '1' }, stdio: 'inherit' })
  ctx = await startBrowser('check-topics-hosted', out + '/')
  const { browser, url } = ctx
  const base = url.replace('?demo=1', '')
  const F = await fixtures()

  const open = async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    page.sockets = []
    page.errors = []
    page.on('websocket', (w) => page.sockets.push(w.url()))
    page.on('pageerror', (e) => page.errors.push(String(e)))
    await page.addInitScript(() => {
      try {
        localStorage.setItem('roco.tour.v1', '1')
        localStorage.setItem('roco.ui.v1', JSON.stringify({ theme: 'dark', intros: ['run', 'analyze', 'review'] }))
      } catch {}
    })
    return page
  }

  // 1. no ?ws=: the page runs the sample (the connect screen does not show on the hosted site), and the workbench opens without a single
  //    socket, and still reads a recording from a file
  {
    const page = await open()
    try {
      await page.goto(base)
      await page.locator('button[data-action=topics]').waitFor({ timeout: PAGE_READY_MS })
      await page.waitForTimeout(1000)
      check(page.sockets.length === 0, `hosted build: the page opens 0 sockets (${page.sockets.join(', ')})`)
      await page.locator('button[data-action=topics]').click()
      await page.locator('#topics').waitFor({ timeout: PAGE_READY_MS })
      await page.waitForTimeout(1500)
      check(page.sockets.length === 0, `hosted build: the topic workbench opens 0 sockets (${page.sockets.join(', ')})`)
      await page.locator('input[type=file][accept=".mcap"]').setInputFiles({ name: 'check.mcap', mimeType: 'application/octet-stream', buffer: F.mcap })
      await page.waitForSelector('table tbody tr', { timeout: 10000 })
      check(page.sockets.length === 0, `hosted build: a recording opened in the workbench still opens 0 sockets (${page.sockets.join(', ')})`)
      check(page.errors.length === 0, `hosted build: no page errors (${page.errors[0] ?? ''})`)

      // leaving the sample (the palette's Reconnect) ends the surface's own "sample" guard, but the address still says there is no bridge:
      // the page's own socket may try its default address (one), the workbench must not open a second
      await page.keyboard.press('Control+k')
      await page.waitForTimeout(200)
      await page.keyboard.type('Reconnect to the bridge')
      await page.keyboard.press('Enter')
      await page.waitForTimeout(1200)
      check(page.sockets.length === 1, `hosted build: after Reconnect only the page's own socket opens, not the workbench's (${page.sockets.length} sockets)`)
    } finally {
      await page.close()
    }
  }

  // 2. with ?ws= the page may open sockets, and the workbench's own socket reaches the bridge (so the check above can fail)
  {
    const fake = await newBridge(F.channels)
    const page = await open()
    try {
      let routed = 0
      await page.routeWebSocket(/^ws:\/\/bridge\.test:8765\//, (ws) => {
        routed++
        attachRoute(fake, ws)
      })
      await page.goto(base + '?ws=' + encodeURIComponent(BRIDGE))
      await page.locator('button[data-action=topics]').click({ timeout: PAGE_READY_MS })
      await page.waitForSelector('table tbody tr', { timeout: 10000 })
      check(routed >= 2, `hosted build with ?ws=: the page opens its own socket and the workbench's (${routed} sockets to the address in the link)`)
      check(fake.allFrames().some((f) => f.type === 'hello'), 'hosted build with ?ws=: the workbench says hello to the bridge')
    } finally {
      await page.close()
    }
  }
} finally {
  if (ctx) await ctx.close()
  rmSync(out, { recursive: true, force: true })
}
finish('check-topics-hosted')
