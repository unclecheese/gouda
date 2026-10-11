// `terminal:command`, the step kind this plugin adds to workflows. It runs a captured child process
// rather than a PTY: a clean stdout can't be read back out of a terminal, and nobody may be watching.
import { cancelledOutcome, type StepKindContribution, type StepValidator } from '@gouda/plugin-workflows/contract.ts'
import { scrubbedEnv } from '@gouda/server/child-env.ts'
import { runShell } from '@gouda/server/exec.ts'
import type { WorktreeStore } from '@gouda/server/worktrees.ts'

export const COMMAND_TIMEOUT_MS = 120_000
export const MIN_COMMAND_TIMEOUT_MS = 1_000
export const MAX_COMMAND_TIMEOUT_MS = 600_000
/** How much of the output a failed command's error repeats. Enough to read, short enough for a run list. */
const ERROR_TAIL = 300

type CommandConfig = { command?: unknown; timeoutMs?: unknown; allowFailure?: unknown; env?: unknown }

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

// The host has already checked the fields' types and the timeout's range; this checks what they say.
const validateCommand: StepValidator = (step, { label }) => {
  const config = (step.with ?? {}) as CommandConfig
  if (typeof config.env !== 'string') return []
  return parseEnvLines(config.env).problems.map((problem) => `${label} env: ${problem}`)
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
  },
  required: ['exitCode', 'passed', 'stdout', 'stderr', 'truncated'],
}

export type CommandStepServices = { worktrees: WorktreeStore; env: NodeJS.ProcessEnv }

/** `terminal:command`: one shell command in the worktree, streamed and captured. `services` is null until the plugin inits. */
export function commandStep(services: () => CommandStepServices | null): StepKindContribution {
  return {
    describe: {
      label: 'Run a command',
      description: 'Run one shell command in the worktree and hand its output to the next step.',
      icon: 'terminal',
      body: 'command',
      fields: [
        { id: 'command', label: 'Command', type: 'textarea', required: true, templates: true, placeholder: 'pnpm test', hint: 'Run with your login shell in the worktree.' },
        { id: 'timeoutMs', label: 'Timeout', type: 'number', min: MIN_COMMAND_TIMEOUT_MS, max: MAX_COMMAND_TIMEOUT_MS, hint: `Milliseconds. Defaults to ${COMMAND_TIMEOUT_MS}.` },
        { id: 'allowFailure', label: 'Allow failure', type: 'boolean', hint: 'A non-zero exit becomes an answer the next step can read, not a failed run.' },
        { id: 'env', label: 'Environment', type: 'textarea', hint: 'One KEY=value per line, added to the environment. Never put a secret here: a workflow file is committed.' },
      ],
      output: {
        description: 'The exit code, whether it passed (exited 0), stdout and stderr, and whether the output was cut short. With allow failure, an if step can branch on passed.',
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
      let cwd: string
      try {
        cwd = ready.worktrees.get(ctx.run.worktreeId).path
      } catch {
        return { status: 'failed', error: 'The run has no worktree to run in.' }
      }
      const extra = typeof config.env === 'string' ? parseEnvLines(config.env).env : {}
      const timeoutMs = typeof config.timeoutMs === 'number' ? config.timeoutMs : COMMAND_TIMEOUT_MS
      const started = Date.now()
      const result = await runShell(command, {
        cwd,
        env: { ...scrubbedEnv(ready.env), ...extra },
        timeoutMs,
        signal: ctx.signal,
        onStdout: (text) => ctx.emit({ at: Date.now(), event: { type: 'stdout', text } }),
        onStderr: (text) => ctx.emit({ at: Date.now(), event: { type: 'stderr', text } }),
      })
      const structured = { exitCode: result.code, passed: result.code === 0, stdout: result.stdout, stderr: result.stderr, truncated: result.truncated }
      const data = { result: { durationMs: Date.now() - started }, structured }
      if (result.aborted) return cancelledOutcome
      if (result.timedOut) return { status: 'failed', error: `The command did not finish within ${timeoutMs}ms.`, ...data }
      // A non-zero exit fails the step unless it says otherwise. Then it's an answer, and a later step can read the code.
      if (result.code !== 0 && config.allowFailure !== true) {
        const tail = result.stderr.trim().slice(-ERROR_TAIL) || result.stdout.trim().slice(-ERROR_TAIL)
        return { status: 'failed', error: `The command exited ${result.code}${tail ? `: ${tail}` : '.'}`, ...data }
      }
      return { status: 'done', ...data, handoff: result.stdout.trim() || undefined }
    },
  }
}
