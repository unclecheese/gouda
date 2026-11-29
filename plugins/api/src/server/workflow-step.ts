// `api:request`, the step kind this plugin adds to workflows: send a saved request, or one written
// into the step, through the same path the API tool sends with, in the run's worktree.
import { cancelledOutcome, type StepKindContribution, type StepValidator } from '@gouda/plugin-workflows/contract.ts'
import type { ProjectStore } from '@gouda/server/projects.ts'
import type { WorktreeStore } from '@gouda/server/worktrees.ts'
import { BODY_MODES, HTTP_METHODS, type ApiRequestSpec, type BodyMode, type KeyValue } from '../contract.ts'
import { send, SendError, type SendServices } from './send.ts'

export type ApiStepServices = SendServices & { worktrees: WorktreeStore; projects: ProjectStore }

type StepConfig = { savedRequest?: unknown; method?: unknown; url?: unknown; headers?: unknown; bodyMode?: unknown; body?: unknown }

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/** Headers as a `Name: value` line each, or a table of name to value. */
export function headerList(value: unknown): KeyValue[] {
  if (typeof value === 'string') {
    return value.split('\n').flatMap((line) => {
      const at = line.indexOf(':')
      const name = at > 0 ? line.slice(0, at).trim() : ''
      return name ? [{ name, value: line.slice(at + 1).trim(), enabled: true }] : []
    })
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return Object.entries(value).map(([name, v]) => ({ name, value: String(v), enabled: true }))
  return []
}

const validate: StepValidator = (step, { label }) => {
  const config = (step.with ?? {}) as StepConfig
  const saved = text(config.savedRequest)
  const url = text(config.url)
  if (saved && url) return [`${label} sets both a saved request and a URL; keep one`]
  if (!saved && !url) return [`${label} needs either a saved request or a URL`]
  return []
}

/** The decoded body, as the next step's prompt reads it, cut at a size a prompt can take. */
const MAX_HANDOFF = 64 * 1024

export function requestStep(services: () => ApiStepServices | null): StepKindContribution {
  return {
    describe: {
      label: 'Send an API request',
      description: 'Send one of the project’s saved API requests, or one written here, from the run’s worktree, and hand on the response.',
      icon: 'api',
      fields: [
        { id: 'savedRequest', label: 'Saved request', type: 'text', hint: 'A project request, as folder/name or just its name. One of a saved request and a URL, not both.' },
        { id: 'method', label: 'Method', type: 'select', options: HTTP_METHODS.map((m) => ({ value: m, label: m })), default: 'GET' },
        { id: 'url', label: 'URL', type: 'text', templates: true, placeholder: '{{devServer}}/api/health' },
        { id: 'headers', label: 'Headers', type: 'textarea', templates: true, placeholder: 'Accept: application/json', hint: 'One Name: value per line.' },
        { id: 'bodyMode', label: 'Body type', type: 'select', options: BODY_MODES.filter((m) => m !== 'form').map((m) => ({ value: m, label: m === 'none' ? 'None' : m === 'json' ? 'JSON' : 'Text' })), default: 'none' },
        { id: 'body', label: 'Body', type: 'textarea', templates: true },
      ],
      output: { description: 'The status, the response headers, and the body as text. A 4xx or 5xx still finishes the step, so a later step can decide on the status.' },
    },
    validate,
    handler: async (ctx) => {
      const current = services()
      if (!current) return { status: 'failed', error: 'The API plugin has not started.' }
      let worktree, project
      try {
        worktree = current.worktrees.get(ctx.worktreeId)
        project = current.projects.get(worktree.projectId)
      } catch {
        return { status: 'failed', error: 'The run has no worktree to send from.' }
      }
      const config = (ctx.def.with ?? {}) as StepConfig
      let spec: ApiRequestSpec
      const name = text(config.savedRequest)
      if (name) {
        const saved = await current.store.projectRequestNamed(project.id, name)
        if (!saved) return { status: 'failed', error: `This project has no saved request called '${name}'.` }
        if (saved.unreadable) return { status: 'failed', error: `The saved request '${name}' couldn't be decrypted. Open it in the API tool and save it again.` }
        spec = saved
      } else {
        const bodyMode = BODY_MODES.includes(config.bodyMode as BodyMode) ? (config.bodyMode as BodyMode) : 'none'
        spec = {
          method: text(config.method).toUpperCase() || 'GET',
          url: text(config.url),
          headers: headerList(config.headers),
          bodyMode,
          body: typeof config.body === 'string' ? config.body : '',
          auth: { mode: 'none' },
          vars: {},
        }
      }
      let result
      try {
        result = await send(current, worktree, project, spec, ctx.signal)
      } catch (error) {
        if (ctx.signal.aborted) return cancelledOutcome
        return { status: 'failed', error: error instanceof SendError ? error.message : 'The request couldn’t be sent.' }
      }
      if (!result.ok) return { status: 'failed', error: result.error, structured: { url: result.url, code: result.code } }
      const body = Buffer.from(result.bodyBase64, 'base64').toString('utf8')
      const structured = { status: result.status, statusText: result.statusText, url: result.url, headers: Object.fromEntries(result.headers), body, durationMs: result.durationMs, truncated: result.truncated }
      ctx.emit({ at: Date.now(), event: { type: 'progress', text: `${result.status} ${result.statusText} in ${result.durationMs} ms` } })
      const handoff = `${result.status} ${result.statusText}\n\n${body.length > MAX_HANDOFF ? `${body.slice(0, MAX_HANDOFF)}\n…` : body}`
      return { status: 'done', structured, handoff }
    },
  }
}
