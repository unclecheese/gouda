// One headless browser for the service, launched on the first call, and a private context and page per session,
// so sessions never share cookies or logins. Claude acts through refs from the accessibility tree, read over CDP,
// and each click or keystroke goes to the node a ref resolved to, so the page can't swap in another element.
//
// Top-level navigations are checked over CDP's Fetch domain rather than Playwright's routes, because Playwright
// lets every redirect hop through unrouted, and a redirect is the easiest way off an allowed site.
//
// Nothing is downloaded: this drives the Chrome or Chromium already installed, or the browser path setting.
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core'
import { ToolError, type AgentToolCaller } from '@gouda/plugin-agents/server/tools.ts'
import type { ProcessRegistry } from '@gouda/server/processes.ts'
import { buildAxTree, capSnapshot, renderAxTree, resolveRef, type AxRef, type AxSnapshot, type CdpAxNode } from './ax-tree.ts'
import { BrowserDiagnostics } from './diagnostics.ts'
import { urlVerdict, type UrlVerdict } from './url-policy.ts'

export type LaunchOptions = { channel?: string; executablePath?: string; handleSIGINT?: boolean; handleSIGTERM?: boolean; handleSIGHUP?: boolean }

/** Starts a browser, as playwright-core's `chromium.launch` does. Tests pass a fake. */
export type Launch = (options: LaunchOptions) => Promise<Browser>

/** playwright-core's own launcher, loaded on the first launch so a service that never browses never loads it. */
export const launchChromium: Launch = async (options) => (await import('playwright-core')).chromium.launch(options)

export type BrowserCaller = Pick<AgentToolCaller, 'sessionId' | 'worktreeId'>

export const NO_BROWSER = 'No Chrome or Chromium on this Mac. Install Google Chrome, or set a browser path in Settings.'
export const NOTHING_OPEN = "Nothing is open in Claude's browser yet. Open a page with browser_open first."
export const MAX_BROWSER_SESSIONS = 4
export const IDLE_MS = 10 * 60_000
export const VIEWPORT = { width: 1280, height: 800 }
export const SNAPSHOT_LIMIT = 40_000
const CHANNELS = ['chrome', 'chromium']
// The service's own shutdown closes the browser, so Playwright mustn't exit the process under it on a signal.
const QUIET = { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }
const ERRORS: ReadonlySet<string> = new Set(['error', 'pageerror', 'requestfailed', 'response', 'blocked'])

export type BrowserPoolDeps = {
  launch: Launch
  /** The browser path setting, tried when neither channel launches. */
  browserPath: () => string | null
  /** The worktree's dev server origin, which its sessions open freely, or null when it has none running. */
  devOrigin: (worktreeId: string) => string | null
  idleMs?: number
  /** Tracks Chrome's process group, so the service stops it when it closes. */
  processes?: ProcessRegistry
}

export type Opened = { url: string; title: string; status: number | null; snapshot: string }

type Entry = {
  sessionId: string
  worktreeId: string
  context: BrowserContext
  page: Page
  cdp: CDPSession
  diagnostics: BrowserDiagnostics
  snapshot: AxSnapshot | null
  /** The page's own frame, whose navigations the guard checks. */
  frameId: string
  /** The last top-level navigation the guard stopped. */
  blocked: string | null
  timer: ReturnType<typeof setTimeout> | null
}

/** The slice of CDP's `Fetch.requestPaused` the guard reads. */
type RequestPaused = { requestId: string; frameId: string; request: { url: string } }

/** The origins a session may open beyond loopback and its dev server, which outlive its context. */
type Grant = { worktreeId: string; origins: Set<string> }

export class BrowserPool {
  readonly #deps: BrowserPoolDeps
  readonly #entries = new Map<string, Entry>()
  readonly #creating = new Map<string, Promise<Entry>>()
  readonly #grants = new Map<string, Grant>()
  #browser: Promise<Browser> | null = null
  #closed = false

  constructor(deps: BrowserPoolDeps) {
    this.#deps = deps
  }

  /** What opening `url` takes in the caller's session. */
  verdict(caller: BrowserCaller, url: string): UrlVerdict {
    return urlVerdict(url, this.#origins(caller.sessionId, caller.worktreeId))
  }

  /** Lets the caller's session open `origin` from now on. */
  allow(caller: BrowserCaller, origin: string): void {
    const grant = this.#grants.get(caller.sessionId) ?? { worktreeId: caller.worktreeId, origins: new Set<string>() }
    grant.origins.add(origin)
    this.#grants.set(caller.sessionId, grant)
  }

  async open(caller: BrowserCaller, url: string): Promise<Opened> {
    return this.#attempt(caller, async (entry) => {
      entry.blocked = null
      let status: number | null = null
      try {
        status = (await entry.page.goto(url, { waitUntil: 'domcontentloaded' }))?.status() ?? null
      } catch (error) {
        if (entry.blocked) throw new ToolError(`Gouda stopped ${url} going on to ${entry.blocked}, which this session hasn't allowed. Open that address with browser_open to ask the user.`)
        if (!reason(error).includes('ERR_ABORTED')) throw new ToolError(`Couldn't open ${url}: ${reason(error)}`)
      }
      return { url: entry.page.url(), title: await entry.page.title(), status, snapshot: await this.#snapshot(entry) }
    })
  }

  async snapshot(caller: BrowserCaller): Promise<{ url: string; title: string; snapshot: string }> {
    return this.#attempt(caller, async (entry) => {
      opened(entry)
      return { url: entry.page.url(), title: await entry.page.title(), snapshot: await this.#snapshot(entry) }
    })
  }

  async click(caller: BrowserCaller, ref: string): Promise<{ clicked: string; url: string }> {
    return this.#attempt(caller, async (entry) => {
      const target = resolveRef(entry.snapshot, ref)
      await entry.cdp.send('DOM.getDocument')
      await entry.cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backendNodeId }).catch(() => undefined)
      const { model } = await entry.cdp.send('DOM.getBoxModel', { backendNodeId: target.backendNodeId })
      // `content` is the quad [x1,y1, x2,y2, x3,y3, x4,y4], so its centre is the middle of a diagonal.
      const [x1 = 0, y1 = 0, , , x3 = 0, y3 = 0] = model.content
      await entry.page.mouse.click((x1 + x3) / 2, (y1 + y3) / 2)
      return { clicked: named(target, ref), url: entry.page.url() }
    })
  }

  async type(caller: BrowserCaller, ref: string, text: string, submit: boolean): Promise<{ typed: string; url: string }> {
    return this.#attempt(caller, async (entry) => {
      const target = resolveRef(entry.snapshot, ref)
      const { backendNodeId } = target
      await entry.cdp.send('DOM.getDocument')
      const { object } = await entry.cdp.send('DOM.resolveNode', { backendNodeId })
      await entry.cdp.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: 'function () { if ("value" in this) { this.value = ""; this.dispatchEvent(new Event("input", { bubbles: true })) } }',
      })
      await entry.cdp.send('DOM.focus', { backendNodeId })
      await entry.page.keyboard.insertText(text)
      if (submit) await entry.page.keyboard.press('Enter')
      return { typed: named(target, ref), url: entry.page.url() }
    })
  }

  async screenshot(caller: BrowserCaller, fullPage: boolean): Promise<{ url: string; title: string; png: Uint8Array }> {
    return this.#attempt(caller, async (entry) => {
      opened(entry)
      const png = await entry.page.screenshot({ type: 'png', fullPage })
      return { url: entry.page.url(), title: await entry.page.title(), png }
    })
  }

  async console(caller: BrowserCaller, errorsOnly: boolean): Promise<string[]> {
    return this.#attempt(caller, async (entry) => entry.diagnostics.lines(errorsOnly ? (kind) => ERRORS.has(kind) : undefined))
  }

  /** Closes a session's context and forgets what it was allowed, as when the session closes. */
  async release(sessionId: string): Promise<void> {
    this.#grants.delete(sessionId)
    await this.#creating.get(sessionId)?.catch(() => undefined)
    const entry = this.#entries.get(sessionId)
    if (entry) await this.#close(entry)
  }

  /** Releases every session in a worktree, as when it's archived or deleted. */
  async releaseWorktree(worktreeId: string): Promise<void> {
    const sessions = new Set([...this.#grants].filter(([, grant]) => grant.worktreeId === worktreeId).map(([id]) => id))
    for (const entry of this.#entries.values()) if (entry.worktreeId === worktreeId) sessions.add(entry.sessionId)
    await Promise.all([...sessions].map((id) => this.release(id)))
  }

  async close(): Promise<void> {
    this.#closed = true
    await Promise.allSettled(this.#creating.values())
    await Promise.allSettled([...this.#entries.values()].map((entry) => this.#close(entry)))
    const browser = this.#browser
    this.#browser = null
    await browser?.then((b) => b.close()).catch(() => undefined)
  }

  #origins(sessionId: string, worktreeId: string): string[] {
    const dev = this.#deps.devOrigin(worktreeId)
    return [...(dev ? [dev] : []), ...(this.#grants.get(sessionId)?.origins ?? [])]
  }

  /** Runs `action` on the caller's page, telling Claude in so many words when it can't. */
  async #attempt<T>(caller: BrowserCaller, action: (entry: Entry) => Promise<T>): Promise<T> {
    if (this.#closed) throw new ToolError("Claude's browser has closed.")
    try {
      return await action(await this.#entry(caller))
    } catch (error) {
      throw error instanceof ToolError ? error : new ToolError(reason(error))
    }
  }

  async #entry(caller: BrowserCaller): Promise<Entry> {
    const existing = this.#entries.get(caller.sessionId)
    if (existing && !existing.page.isClosed()) {
      this.#touch(existing)
      return existing
    }
    if (existing) await this.#close(existing)
    let creating = this.#creating.get(caller.sessionId)
    if (!creating) {
      creating = this.#create(caller).finally(() => this.#creating.delete(caller.sessionId))
      this.#creating.set(caller.sessionId, creating)
    }
    return creating
  }

  async #create({ sessionId, worktreeId }: BrowserCaller): Promise<Entry> {
    const browser = await this.#launch()
    const context = await browser.newContext({ viewport: VIEWPORT })
    let entry: Entry
    try {
      const page = await context.newPage()
      const cdp = await context.newCDPSession(page)
      const { frameTree } = await cdp.send('Page.getFrameTree')
      entry = { sessionId, worktreeId, context, page, cdp, frameId: frameTree.frame.id, diagnostics: new BrowserDiagnostics(), snapshot: null, blocked: null, timer: null }
      this.#listen(entry)
      cdp.on('Fetch.requestPaused', (event) => void this.#guard(entry, event))
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] })
    } catch (error) {
      await context.close().catch(() => undefined)
      throw error
    }
    if (this.#closed) {
      await context.close().catch(() => undefined)
      throw new ToolError("Claude's browser has closed.")
    }
    this.#entries.set(sessionId, entry)
    this.#touch(entry)
    for (const oldest of [...this.#entries.values()].slice(0, Math.max(0, this.#entries.size - MAX_BROWSER_SESSIONS))) await this.#close(oldest)
    return entry
  }

  #listen(entry: Entry): void {
    const { context, page, diagnostics } = entry
    page.on('console', (message) => diagnostics.append(message.type(), message.text()))
    page.on('pageerror', (error) => diagnostics.append('pageerror', error.message))
    // A navigation the guard stopped, or one overtaken by another, is no failure of the page's.
    page.on('requestfailed', (request) => {
      const failure = request.failure()?.errorText ?? 'failed'
      if (!(request.isNavigationRequest() && failure.includes('ERR_ABORTED'))) diagnostics.append('requestfailed', `${request.method()} ${request.url()}: ${failure}`)
    })
    page.on('response', (response) => {
      if (response.status() >= 400) diagnostics.append('response', `${response.status()} ${response.request().method()} ${response.url()}`)
    })
    // Refs belong to the page they were read from.
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) entry.snapshot = null
    })
    // Claude drives one page, and a popup would be a page the guard doesn't watch.
    context.on('page', (popup) => {
      if (popup === page) return
      diagnostics.append('blocked', "Gouda closed a popup: Claude's browser keeps to one page.")
      void popup.close().catch(() => undefined)
    })
  }

  /**
   * Stops a top-level navigation to an origin the session may not open, whether a link, a script or any hop of a
   * redirect, before it's sent. Aborted rather than blocked, so Chrome stays on the page instead of showing an error.
   */
  async #guard(entry: Entry, event: RequestPaused): Promise<void> {
    const { requestId, request } = event
    if (event.frameId === entry.frameId && urlVerdict(request.url, this.#origins(entry.sessionId, entry.worktreeId)).kind !== 'free') {
      entry.blocked = request.url
      entry.diagnostics.append('blocked', `Gouda stopped a navigation to ${request.url}, which this session hasn't allowed.`)
      await entry.cdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => undefined)
      return
    }
    await entry.cdp.send('Fetch.continueRequest', { requestId }).catch(() => undefined)
  }

  async #snapshot(entry: Entry): Promise<string> {
    await entry.cdp.send('Accessibility.enable')
    const { nodes } = await entry.cdp.send('Accessibility.getFullAXTree')
    entry.snapshot = buildAxTree(nodes as CdpAxNode[])
    return capSnapshot(renderAxTree(entry.snapshot.tree), SNAPSHOT_LIMIT)
  }

  /** Marks a session's context as just used: last to close at the cap, and its idle close put off. */
  #touch(entry: Entry): void {
    this.#entries.delete(entry.sessionId)
    this.#entries.set(entry.sessionId, entry)
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => void this.#close(entry), this.#deps.idleMs ?? IDLE_MS)
    entry.timer.unref?.()
  }

  async #close(entry: Entry): Promise<void> {
    if (entry.timer) clearTimeout(entry.timer)
    if (this.#entries.get(entry.sessionId) === entry) this.#entries.delete(entry.sessionId)
    await entry.context.close().catch(() => undefined)
    if (!this.#entries.size && !this.#creating.size && !this.#closed) await this.#quit()
  }

  /** Closes the browser while no session has a context, so an idle service holds no Chrome. */
  async #quit(): Promise<void> {
    const browser = this.#browser
    this.#browser = null
    await browser?.then((b) => b.close()).catch(() => undefined)
  }

  #launch(): Promise<Browser> {
    this.#browser ??= this.#start().catch((error) => {
      this.#browser = null
      throw error
    })
    return this.#browser
  }

  async #start(): Promise<Browser> {
    const path = this.#deps.browserPath()
    for (const options of [...CHANNELS.map((channel) => ({ channel })), ...(path ? [{ executablePath: path }] : [])]) {
      let browser: Browser
      try {
        browser = await this.#deps.launch({ ...options, ...QUIET })
      } catch {
        continue
      }
      browser.on('disconnected', () => this.#lost(browser))
      void this.#track(browser)
      return browser
    }
    throw new ToolError(path ? `No Chrome or Chromium on this Mac, and the browser at ${path} didn't start. Check the browser path in Settings.` : NO_BROWSER)
  }

  /** Playwright starts Chrome in a process group of its own, which it leads. */
  async #track(browser: Browser): Promise<void> {
    const pid = await browserPid(browser)
    if (pid == null) return
    const release = this.#deps.processes?.add(pid) ?? (() => {})
    if (browser.isConnected()) browser.once('disconnected', release)
    else release()
  }

  /** The browser crashed or was closed under the pool: the next call starts another. */
  #lost(browser: Browser): void {
    void this.#browser?.then((current) => {
      if (current !== browser) return
      this.#browser = null
      for (const entry of this.#entries.values()) if (entry.timer) clearTimeout(entry.timer)
      this.#entries.clear()
    }, () => undefined)
  }
}

/** Chrome's own pid, which Playwright doesn't expose, or null when the browser can't say. */
async function browserPid(browser: Browser): Promise<number | null> {
  try {
    const cdp = await browser.newBrowserCDPSession()
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
    await cdp.detach()
    return processInfo.find((process) => process.type === 'browser')?.id ?? null
  } catch {
    return null
  }
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const named = (target: AxRef, ref: string): string => target.name ?? `${target.role} ${ref}`

function opened(entry: Entry): void {
  if (entry.page.url() === 'about:blank') throw new ToolError(NOTHING_OPEN)
}
