// The step kinds this plugin adds to workflows. `terminal:command` runs a captured child process rather
// than a PTY: a clean stdout can't be read back out of a terminal, and nobody may be watching.
import { cancelledOutcome, type StepKindContribution, type StepValidator } from '@gouda/plugin-workflows/contract.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { scrubbedEnv } from '@gouda/server/child-env.ts'
import { worktreeCommandEnv } from '@gouda/server/command-context.ts'
import type { EventBus } from '@gouda/server/events.ts'
import { runShell } from '@gouda/server/exec.ts'
import type { ProcessRegistry } from '@gouda/server/processes.ts'
import type { ProjectStore } from '@gouda/server/projects.ts'
import type { WorktreeStore } from '@gouda/server/worktrees.ts'
import type { DevServerStatus } from '../contract.ts'
import type { DevServers } from './dev-servers.ts'
import { joinPath } from './url-path.ts'

export const COMMAND_TIMEOUT_MS = 120_000
/** How much of the output a failed command's error repeats. Enough to read, short enough for a run list. */
const ERROR_TAIL = 300

type CommandConfig = { command?: unknown; timeoutMs?: unknown; allowFailure?: unknown; env?: unknown; json?: unknown }

/** `KEY=value` per line. A line without an `=` is a mistake worth naming rather than dropping. */
export function parseEnvLines(text: string): { env: Record<string, string>; problems: string[] } {
  const env: Record<string, string> = {}
  const problems: string[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const at = trimmed.indexOf('=')
    const name = at > 0 ? trimmed.slice(0, at).trim() : ''
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      problems.push(`'${trimmed.slice(0, 40)}' is not a KEY=value line`)
      continue
    }
    env[name] = trimmed.slice(at + 1).trim()
  }
  return { env, problems }
}

// The host has already checked the fields' types; this checks what they say. A timeout is the step's, so one
// in `with` would sit there unread.
const validateCommand: StepValidator = (step, { label }) => {
  const config = (step.with ?? {}) as CommandConfig
  const problems = config.timeoutMs === undefined ? [] : [`${label} sets timeoutMs in [steps.with]. Set timeout_ms on the step instead.`]
  if (typeof config.env !== 'string') return problems
  return [...problems, ...parseEnvLines(config.env).problems.map((problem) => `${label} env: ${problem}`)]
}

/** What a command hands on, so a later step can bind to whether it passed rather than ask an agent. */
const COMMAND_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    exitCode: { type: 'integer' },
    passed: { type: 'boolean' },
    stdout: { type: 'string' },
    stderr: { type: 'string' },
    truncated: { type: 'boolean' },
    json: {},
  },
  required: ['exitCode', 'passed', 'stdout', 'stderr', 'truncated'],
}

/** How much of output that isn't JSON its error repeats. */
const NOT_JSON_TAIL = 200

/** stdout read as JSON, or why it can't be. */
function readJson(stdout: string, truncated: boolean): { value: unknown } | { error: string } {
  if (truncated) return { error: 'The command printed too much to read as JSON.' }
  try {
    return { value: JSON.parse(stdout) }
  } catch {
    const text = stdout.trim()
    return { error: text ? `The command's output isn't JSON: ${text.slice(0, NOT_JSON_TAIL)}` : 'The command printed nothing to read as JSON.' }
  }
}

export type CommandStepServices = { worktrees: WorktreeStore; projects: Pick<ProjectStore, 'get'>; env: NodeJS.ProcessEnv; processes: ProcessRegistry }

/** `terminal:command`: one shell command in the worktree, streamed and captured. `services` is null until the plugin inits. */
export function commandStep(services: () => CommandStepServices | null): StepKindContribution {
  return {
    describe: {
      label: 'Run a command',
      description: 'Run one shell command in the worktree and hand its output to the next step. It gets the worktree as GOUDA_PATH, GOUDA_BRANCH, GOUDA_PR_NUMBER and so on.',
      icon: 'terminal',
      body: 'command',
      defaultTimeoutMs: COMMAND_TIMEOUT_MS,
      fields: [
        { id: 'command', label: 'Command', type: 'textarea', required: true, templates: true, placeholder: 'pnpm test', hint: 'Run with your login shell in the worktree.' },
        { id: 'allowFailure', label: 'Allow failure', type: 'boolean', hint: 'A non-zero exit becomes an answer the next step can read, not a failed run.' },
        { id: 'env', label: 'Environment', type: 'textarea', hint: 'One KEY=value per line, added to the environment. Never put a secret here: a workflow file is committed.' },
        { id: 'json', label: 'Read output as JSON', type: 'boolean', hint: "Hands stdout on parsed, as json, for a for-each's items or an if step to read. Output that isn't JSON fails the step." },
      ],
      output: {
        description: 'The exit code, whether it passed (exited 0), stdout and stderr, and whether the output was cut short. With allow failure, an if step can branch on passed. With read output as JSON, a command that passed also hands on json, its stdout parsed.',
        schema: COMMAND_OUTPUT_SCHEMA,
      },
    },
    validate: validateCommand,
    handler: async (ctx) => {
      const config = (ctx.def.with ?? {}) as CommandConfig
      const command = typeof config.command === 'string' ? config.command : ''
      if (!command.trim()) return { status: 'failed', error: 'This step has no command.' }
      const ready = services()
      if (!ready) return { status: 'failed', error: 'The terminal plugin has not started.' }
      let worktree: Worktree
      try {
        worktree = ready.worktrees.get(ctx.run.worktreeId)
      } catch {
        return { status: 'failed', error: 'The run has no worktree to run in.' }
      }
      const extra = typeof config.env === 'string' ? parseEnvLines(config.env).env : {}
      const started = Date.now()
      const result = await runShell(command, {
        cwd: worktree.path,
        env: { ...scrubbedEnv(ready.env), ...worktreeCommandEnv(ready.projects.get(worktree.projectId), worktree), ...extra },
        signal: ctx.signal,
        processes: ready.processes,
        onStdout: (text) => ctx.emit({ at: Date.now(), event: { type: 'stdout', text } }),
        onStderr: (text) => ctx.emit({ at: Date.now(), event: { type: 'stderr', text } }),
      })
      const structured = { exitCode: result.code, passed: result.code === 0, stdout: result.stdout, stderr: result.stderr, truncated: result.truncated }
      const data = { result: { durationMs: Date.now() - started }, structured }
      if (result.aborted) return cancelledOutcome
      // A non-zero exit fails the step unless it says otherwise. Then it's an answer, and a later step can read the code.
      if (result.code !== 0 && config.allowFailure !== true) {
        const tail = result.stderr.trim().slice(-ERROR_TAIL) || result.stdout.trim().slice(-ERROR_TAIL)
        return { status: 'failed', error: `The command exited ${result.code}${tail ? `: ${tail}` : '.'}`, ...data }
      }
      if (config.json === true && result.code === 0) {
        const read = readJson(result.stdout, result.truncated)
        if ('error' in read) return { status: 'failed', error: read.error, ...data }
        return { status: 'done', ...data, structured: { ...structured, json: read.value }, handoff: result.stdout.trim() || undefined }
      }
      return { status: 'done', ...data, handoff: result.stdout.trim() || undefined }
    },
  }
}

const DEV_SERVER_OUTPUT_SCHEMA = {
  type: 'object',
  properties: { url: { type: 'string' }, port: { type: 'integer' } },
  required: ['url', 'port'],
}

export type DevServerStepServices = { devServers: DevServers; events: EventBus }

/** What a step says as the server comes up. */
const progressOf = (status: DevServerStatus): string | null => {
  if (status.state === 'starting') return status.url ? `Waiting for ${status.url} to answer…` : `Starting the dev server on port ${status.port}…`
  if (status.state === 'ready') return `Ready at ${status.url}`
  return null
}

/**
 * `terminal:dev-server`: makes sure the step's worktree's dev server is up, and hands on its URL. Asking again finds
 * it running, so a step picked back up after a restart, or retried, just reads it. `services` is null until the
 * plugin inits.
 */
export function devServerStep(services: () => DevServerStepServices | null): StepKindContribution {
  return {
    describe: {
      label: 'Dev server',
      description: "Make sure the worktree's dev server is up, and hand its URL to the next step.",
      icon: 'server',
      fields: [
        { id: 'path', label: 'Path', type: 'text', placeholder: '/admin', hint: 'Added to the URL handed on, to point the next step at one page.' },
      ],
      output: {
        description: 'The URL the server answers on, with the path, and its port. It stops when the run finishes or is cancelled, and stays up when the run fails, so a retry finds it.',
        schema: DEV_SERVER_OUTPUT_SCHEMA,
      },
    },
    handler: async (ctx) => {
      const ready = services()
      if (!ready) return { status: 'failed', error: 'The terminal plugin has not started.' }
      const { devServers, events } = ready
      const say = (text: string) => ctx.emit({ at: Date.now(), event: { type: 'progress', text } })
      const now = devServers.status(ctx.worktreeId)
      if (now.state === 'ready') say(`The dev server is already running at ${now.url}`)
      let said: string | null = null
      const stopListening = events.subscribe((channel, payload) => {
        const status = payload as DevServerStatus
        if (channel !== 'dev-server:changed' || status.worktreeId !== ctx.worktreeId) return
        const text = progressOf(status)
        if (text && text !== said) say((said = text))
      })
      let aborted!: () => void
      const abort = new Promise<null>((resolve) => (aborted = () => resolve(null)))
      ctx.signal.addEventListener('abort', aborted, { once: true })
      let status: DevServerStatus | null
      try {
        status = await Promise.race([devServers.ensure(ctx.worktreeId, { by: { kind: 'run', runId: ctx.run.id } }), abort])
      } catch (error) {
        return { status: 'failed', error: error instanceof Error ? error.message : String(error) }
      } finally {
        stopListening()
        ctx.signal.removeEventListener('abort', aborted)
      }
      if (!status || ctx.signal.aborted) return cancelledOutcome
      if (status.state !== 'ready' || !status.url || status.port == null) return { status: 'failed', error: status.error ?? "The dev server didn't start." }
      const config = (ctx.def.with ?? {}) as { path?: unknown }
      const path = typeof config.path === 'string' ? config.path.trim() : ''
      const url = path ? joinPath(status.url, path) : status.url
      return { status: 'done', structured: { url, port: status.port }, handoff: url }
    },
  }
}
