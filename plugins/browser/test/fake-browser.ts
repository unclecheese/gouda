// A stand-in for playwright-core's Chrome. Its page loads loopback URLs over real HTTP, pausing each hop for CDP's
// Fetch domain as Chrome does, so redirects meet the guard; other hosts answer 200 without a request.
import { EventEmitter } from 'node:events'
import type { Browser } from 'playwright-core'
import type { CdpAxNode } from '../src/server/ax-tree.ts'
import type { Launch, LaunchOptions } from '../src/server/pool.ts'

/** A valid 1×1 PNG. */
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

/** The page every snapshot reads: a text box and a button. */
export const AX_NODES: CdpAxNode[] = [
  { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Settings' }, childIds: ['2', '3'], backendDOMNodeId: 1 },
  { nodeId: '2', parentId: '1', role: { value: 'textbox' }, name: { value: 'Email' }, backendDOMNodeId: 4 },
  { nodeId: '3', parentId: '1', role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: 5 },
]

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])


export class FakePage extends EventEmitter {
  readonly context: FakeContext
  readonly frame = { parentFrame: () => null }
  readonly clicks: { x: number; y: number }[] = []
  readonly typed: string[] = []
  readonly pressed: string[] = []
  readonly screenshots: { fullPage?: boolean }[] = []
  /** Every URL the page requested, in order, redirects included. */
  readonly requested: string[] = []
  #url = 'about:blank'
  #title = ''
  #closed = false
  readonly mouse = { click: async (x: number, y: number) => void this.clicks.push({ x, y }) }
  readonly keyboard = {
    insertText: async (text: string) => void this.typed.push(text),
    press: async (key: string) => void this.pressed.push(key),
  }

  constructor(context: FakeContext) {
    super()
    this.context = context
  }

  url = () => this.#url
  title = async () => this.#title
  isClosed = () => this.#closed
  mainFrame = () => this.frame

  async goto(url: string) {
    let current = url
    for (let hop = 0; hop < 10; hop++) {
      if ((await this.context.cdp.pause(current)) === 'abort') throw new Error(`page.goto: net::ERR_ABORTED at ${current}`)
      this.requested.push(current)
      if (!LOOPBACK.has(new URL(current).hostname)) return this.#land(current, 200, '')
      const res = await fetch(current, { redirect: 'manual' })
      const body = await res.text()
      const location = res.headers.get('location')
      if (res.status >= 300 && res.status < 400 && location) {
        current = new URL(location, current).href
        continue
      }
      return this.#land(current, res.status, /<title>(.*?)<\/title>/.exec(body)?.[1] ?? '')
    }
    throw new Error('page.goto: net::ERR_TOO_MANY_REDIRECTS')
  }

  async screenshot(options: { fullPage?: boolean }) {
    this.screenshots.push({ fullPage: options.fullPage })
    return PNG
  }

  /** Has the page log `text` to its console as `type`. */
  log(type: string, text: string) {
    this.emit('console', { type: () => type, text: () => text })
  }

  async close() {
    this.#closed = true
  }

  #land(url: string, status: number, title: string) {
    this.#url = url
    this.#title = title
    this.emit('framenavigated', this.frame)
    return { status: () => status }
  }
}

export class FakeCdp extends EventEmitter {
  readonly sent: { method: string; params?: unknown }[] = []
  #intercepting = false
  #requests = 0
  readonly #paused = new Map<string, (decision: 'continue' | 'abort') => void>()

  async send(method: string, params?: unknown) {
    this.sent.push({ method, params })
    const { requestId } = (params ?? {}) as { requestId?: string }
    if (method === 'Fetch.enable') this.#intercepting = true
    if (method === 'Fetch.continueRequest' || method === 'Fetch.failRequest') this.#paused.get(requestId!)?.(method === 'Fetch.continueRequest' ? 'continue' : 'abort')
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } }
    if (method === 'Accessibility.getFullAXTree') return { nodes: AX_NODES }
    if (method === 'DOM.getBoxModel') return { model: { content: [10, 20, 110, 20, 110, 60, 10, 60] } }
    if (method === 'DOM.resolveNode') return { object: { objectId: `node-${(params as { backendNodeId: number }).backendNodeId}` } }
    return {}
  }

  /** What the Fetch domain's client made of a main-frame request: let through, or aborted. */
  pause(url: string): Promise<'continue' | 'abort'> {
    if (!this.#intercepting) return Promise.resolve('continue')
    const requestId = `request-${++this.#requests}`
    return new Promise((resolve) => {
      this.#paused.set(requestId, (decision) => {
        this.#paused.delete(requestId)
        resolve(decision)
      })
      this.emit('Fetch.requestPaused', { requestId, frameId: 'main', resourceType: 'Document', request: { url, method: 'GET' } })
    })
  }
}

export class FakeContext extends EventEmitter {
  readonly options: unknown
  readonly pages: FakePage[] = []
  readonly cdp = new FakeCdp()
  closed = false

  constructor(options: unknown) {
    super()
    this.options = options
  }

  async newPage() {
    const page = new FakePage(this)
    this.pages.push(page)
    this.emit('page', page)
    return page
  }

  async newCDPSession() {
    return this.cdp
  }

  async close() {
    this.closed = true
    for (const page of this.pages) await page.close()
  }
}

export class FakeBrowser extends EventEmitter {
  readonly options: LaunchOptions
  readonly contexts: FakeContext[] = []
  closed = false

  constructor(options: LaunchOptions) {
    super()
    this.options = options
  }

  async newContext(options: unknown) {
    const context = new FakeContext(options)
    this.contexts.push(context)
    return context
  }

  async close() {
    this.closed = true
    for (const context of this.contexts) await context.close()
    this.emit('disconnected')
  }
}

/**
 * A launcher that starts a fake for the channels and paths in `installed`, and fails for the rest as playwright-core
 * does when a browser isn't there.
 */
export function fakeLaunch(installed: string[] = ['chrome']) {
  const attempts: LaunchOptions[] = []
  const browsers: FakeBrowser[] = []
  const launch: Launch = async (options) => {
    attempts.push(options)
    if (!installed.includes(options.channel ?? options.executablePath ?? '')) throw new Error(`browserType.launch: Chromium distribution '${options.channel}' is not found`)
    const browser = new FakeBrowser(options)
    browsers.push(browser)
    return browser as unknown as Browser
  }
  return {
    launch,
    attempts,
    browsers,
    contexts: () => browsers.flatMap((b) => b.contexts),
    pages: () => browsers.flatMap((b) => b.contexts.flatMap((c) => c.pages)),
  }
}
