// Claude's browser against the real Chrome. Opt in with GOUDA_BROWSER_SMOKE=1: it launches the installed browser,
// and skips, saying why, on a Mac without one.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { ProcessRegistry } from '@gouda/server/processes.ts'
import { BrowserPool, launchChromium, NO_BROWSER } from '../src/server/pool.ts'

const PAGE = `<!doctype html><html><head><title>Sign in</title></head><body>
  <label>Email <input id="email"></label>
  <button onclick="console.log('clicked:' + document.getElementById('email').value)">Sign in</button>
  <a href="https://example.invalid/away">Away</a>
  <iframe src="https://example.invalid/frame"></iframe>
  <a href="https://example.invalid/popup" target="_blank">Popup</a>
  <script>console.error('loaded with an error')</script>
</body></html>`

async function serve() {
  const server = createServer((req, res) => {
    if (req.url === '/leave') return res.writeHead(302, { location: 'https://example.invalid/landing' }).end()
    res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, close: () => server.close() }
}

test.runIf(process.env.GOUDA_BROWSER_SMOKE)('the real Chrome opens a page, types, clicks, reads the console, screenshots and stops navigations away', { timeout: 60_000 }, async (ctx) => {
  const folder = mkdtempSync(join(tmpdir(), 'gouda-smoke-'))
  const children = join(folder, 'children.json')
  const pool = new BrowserPool({ launch: launchChromium, browserPath: () => null, devOrigin: () => null, processes: new ProcessRegistry({ file: children }) })
  const caller = { sessionId: 'smoke', worktreeId: 'smoke' }
  const page = await serve()
  try {
    const opened = await pool.open(caller, page.url).catch((error: Error) => {
      if (error.message === NO_BROWSER) ctx.skip(NO_BROWSER)
      throw error
    })
    expect(opened).toMatchObject({ url: page.url, title: 'Sign in', status: 200 })
    await expect.poll(() => (existsSync(children) ? readFileSync(children, 'utf8') : ''), { timeout: 5_000 }).toMatch(/--remote-debugging-pipe/)
    const email = /- textbox "Email".*?\[(e\d+)\]/.exec(opened.snapshot)?.[1]
    const button = /- button "Sign in".*?\[(e\d+)\]/.exec(opened.snapshot)?.[1]
    const away = /- link "Away".*?\[(e\d+)\]/.exec(opened.snapshot)?.[1]
    expect({ email, button, away }, opened.snapshot).toEqual({ email: expect.any(String), button: expect.any(String), away: expect.any(String) })

    await pool.type(caller, email!, 'someone@example.test', false)
    await pool.click(caller, button!)
    await expect.poll(async () => (await pool.console(caller, false)).join('\n'), { timeout: 5_000 }).toContain('[log] clicked:someone@example.test')
    expect(await pool.console(caller, true)).toContain('[error] loaded with an error')

    const shot = await pool.screenshot(caller, false)
    expect(shot.png.byteLength).toBeGreaterThan(1_000)
    expect(Buffer.from(shot.png.subarray(0, 4)).toString('latin1')).toBe('\x89PNG')

    await expect(pool.click(caller, away!)).rejects.toThrow('Clicked "Away", but Gouda stopped the page going on to https://example.invalid/away')
    expect((await pool.console(caller, true)).join('\n')).toContain('[blocked] Gouda stopped a navigation to https://example.invalid/away')
    expect((await pool.snapshot(caller)).url).toBe(page.url)

    const popup = /- link "Popup".*?\[(e\d+)\]/.exec((await pool.snapshot(caller)).snapshot)?.[1]
    await pool.click(caller, popup!)
    await expect.poll(async () => (await pool.console(caller, true)).join('\n'), { timeout: 5_000 }).toContain("[blocked] Gouda closed a popup")
    expect(await pool.console(caller, true)).toContain("[blocked] Gouda stopped https://example.invalid/frame loading in a frame, which this session hasn't allowed.")

    await expect(pool.open(caller, `${page.url}leave`)).rejects.toThrow(`Gouda stopped ${page.url}leave going on to https://example.invalid/landing`)
  } finally {
    await pool.close()
    page.close()
    rmSync(folder, { recursive: true, force: true })
  }
})
