import { z } from 'zod'
import { agentTool, ToolError, WithImages, type AgentTool } from '@gouda/plugin-agents/server/tools.ts'
import type { DevServerBy, DevServers } from '@gouda/plugin-terminal/server/dev-servers.ts'
import { leadingSlash } from '@gouda/plugin-terminal/server/url-path.ts'
import { HttpError } from '@gouda/server/http.ts'
import type { BrowserPool } from './pool.ts'
import { urlVerdict } from './url-policy.ts'

export type BrowserToolServices = { pool: BrowserPool; devServers: DevServers | null }

/** A page as Claude reads it: where it is, then its accessibility tree. */
const pageText = (page: { url: string; title: string; status?: number | null }, snapshot: string) =>
  [`URL: ${page.url}`, `Title: ${page.title}`, ...(page.status !== undefined ? [`Status: ${page.status ?? 'none'}`] : []), '', snapshot].join('\n')

/** A URL as a row shows it: the path on a local server, or the whole address of any other site. */
function shown(url: string): string {
  try {
    const parsed = new URL(url)
    return urlVerdict(url, []).kind === 'free' ? `${parsed.pathname}${parsed.search}` : parsed.href
  } catch {
    return url
  }
}

/** A field of what a tool told Claude as JSON, once it has finished. */
function field(output: string | undefined, key: string): string | null {
  try {
    const value = (JSON.parse(output ?? '') as Record<string, unknown>)[key]
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

/** Claude's browser tools. `services` is null until the browser plugin inits. */
export const browserTools = (services: () => BrowserToolServices | null): AgentTool[] => {
  const ready = (): BrowserToolServices => {
    const found = services()
    if (!found) throw new ToolError("Claude's browser is not available yet.")
    return found
  }
  return [
    agentTool({
      name: 'browser_open',
      description:
        "Opens a page in your own headless browser, private to this session. Give `path` to open a path on this worktree's dev server, " +
        'which starts it if it isn\'t running, or `url` for a whole http or https address. Local addresses open freely; any other site asks the user first. ' +
        'Returns the URL, title, HTTP status and an accessibility snapshot whose refs (e1, e2, …) browser_click and browser_type take.',
      input: z.object({
        path: z.string().optional().describe('A path on the dev server, such as /settings.'),
        url: z.string().optional().describe('A whole http or https address.'),
      }),
      risk: 'read',
      approval: 'ask',
      asks: ({ path, url }, caller) => path == null && url != null && services()?.pool.verdict(caller, url).kind === 'ask',
      asked: () => ({}),
      row: ({ path, url }) => {
        if (path != null || url == null) return { verb: 'opened', action: 'open', subject: leadingSlash(path ?? '') || '/' }
        const local = urlVerdict(url, []).kind === 'free'
        return { verb: 'opened', action: 'open', subject: local ? shown(url) : `${url} in Claude's browser` }
      },
      handler: async ({ path, url }, { sessionId, worktreeId, origin, allowed }) => {
        const { pool, devServers } = ready()
        if ((path == null) === (url == null)) throw new ToolError('Give browser_open either a path on the dev server or a url.')
        let target = url!
        if (path != null) {
          if (!devServers) throw new ToolError('The dev server is not available yet.')
          if (!devServers.configured(worktreeId)) throw new ToolError('This project has no dev server command. Ask the user to set one in Project settings, or open a url instead.')
          const by: DevServerBy = origin?.kind === 'workflow' ? { kind: 'run', runId: origin.runId } : { kind: 'agent', sessionId }
          let status
          try {
            status = await devServers.ensure(worktreeId, { by })
          } catch (error) {
            if (error instanceof HttpError) throw new ToolError(error.message)
            throw error
          }
          if (status.state !== 'ready' || !status.url) throw new ToolError(`The dev server isn't running: ${status.error ?? status.state}. Read its logs with dev_server.`)
          target = `${new URL(status.url).origin}${leadingSlash(path)}`
        }
        const caller = { sessionId, worktreeId }
        const verdict = pool.verdict(caller, target)
        if (verdict.kind === 'refused') throw new ToolError(verdict.reason)
        if (verdict.kind === 'ask') {
          if (!allowed) throw new ToolError(`Opening ${verdict.origin} needs the user's say-so. Call browser_open with its url to ask them.`)
          pool.allow(caller, verdict.origin)
        }
        const page = await pool.open(caller, verdict.url)
        return pageText(page, page.snapshot)
      },
    }),
    agentTool({
      name: 'browser_snapshot',
      description: 'The accessibility tree of the page open in your browser, with refs (e1, e2, …) for browser_click and browser_type. Refs last until the page navigates.',
      input: z.object({}),
      risk: 'read',
      row: () => ({ verb: 'read', subject: 'the page' }),
      handler: async (_input, caller) => {
        const page = await ready().pool.snapshot(caller)
        return pageText(page, page.snapshot)
      },
    }),
    agentTool({
      name: 'browser_click',
      description: 'Clicks an element in your browser by its ref from the last snapshot.',
      input: z.object({ ref: z.string().describe('A ref such as e3.') }),
      risk: 'write',
      row: ({ ref }, output) => {
        const clicked = field(output, 'clicked')
        return { verb: 'clicked', action: 'click', subject: clicked ? JSON.stringify(clicked) : ref }
      },
      handler: async ({ ref }, caller) => ready().pool.click(caller, ref),
    }),
    agentTool({
      name: 'browser_type',
      description: 'Types into a text box in your browser by its ref from the last snapshot, replacing what it held. `submit` presses Enter afterwards.',
      input: z.object({ ref: z.string().describe('A ref such as e3.'), text: z.string(), submit: z.boolean().optional() }),
      risk: 'write',
      row: ({ ref }, output) => {
        const typed = field(output, 'typed')
        return { verb: 'typed into', action: 'type into', subject: typed ? JSON.stringify(typed) : ref }
      },
      handler: async ({ ref, text, submit = false }, caller) => ready().pool.type(caller, ref, text, submit),
    }),
    agentTool({
      name: 'browser_screenshot',
      description: 'A screenshot of the page open in your browser, which you see as an image: the 1280×800 viewport, or the whole page with `fullPage`.',
      input: z.object({ fullPage: z.boolean().optional() }),
      risk: 'read',
      row: (_input, output) => {
        const url = field(output, 'url')
        return { verb: 'took', subject: url ? `a screenshot of ${shown(url)}` : 'a screenshot' }
      },
      handler: async ({ fullPage = false }, caller) => {
        const { url, title, png } = await ready().pool.screenshot(caller, fullPage)
        return new WithImages({ url, title }, [{ mimeType: 'image/png', data: png }])
      },
    }),
    agentTool({
      name: 'browser_console',
      description: "Your browser's recent console output, page errors, failed requests and responses of 400 or more, oldest first. `errorsOnly` leaves out the rest.",
      input: z.object({ errorsOnly: z.boolean().optional() }),
      risk: 'read',
      row: () => ({ verb: 'read', subject: 'the browser console' }),
      handler: async ({ errorsOnly = false }, caller) => {
        const lines = await ready().pool.console(caller, errorsOnly)
        return lines.join('\n') || (errorsOnly ? 'No errors.' : 'Nothing logged.')
      },
    }),
  ]
}
