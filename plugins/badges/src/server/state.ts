import type { CommandContext } from '@gouda/core/command/context.ts'
import { commandEnv, substituteCommand } from '@gouda/core/command/template.ts'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { previewableUrl, urlInOutput } from '@gouda/plugin-preview/server/home.ts'
import { scrubbedEnv } from '@gouda/server/child-env.ts'
import { worktreeCommandContext } from '@gouda/server/command-context.ts'
import { runShell, type ShellResult } from '@gouda/server/exec.ts'
import { badRequest } from '@gouda/server/http.ts'
import type { ProcessRegistry } from '@gouda/server/processes.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import type { ActionLogs } from './logs.ts'
import { BADGE_TONES, type Badge, type BadgeAction, type BadgeActionResult, type BadgeInput, type BadgeParam, type BadgeParamValues, type BadgeState, type BadgeStatus, type BadgeTone } from '../contract.ts'

export type BadgeTimeouts = {
  /** How long a link or check command may run. */
  commandMs: number
  /** How long a link has to answer a check. */
  answerMs: number
  /** How long an action may run. */
  actionMs: number
}

export const DEFAULT_TIMEOUTS: BadgeTimeouts = { commandMs: 15_000, answerMs: 10_000, actionMs: 120_000 }

/** Starts a workflow action's workflow in a worktree, as the workflows plugin does, and answers with its run's id. */
export type BadgeWorkflows = { start(worktreeId: string, workflow: string, inputs: Record<string, BadgeInput>, pr: number | null): Promise<string> }

export type BadgeRunner = { env: NodeJS.ProcessEnv; processes?: ProcessRegistry; timeouts: BadgeTimeouts; workflows?: BadgeWorkflows; logs?: ActionLogs }

const MAX_OUTPUT_BYTES = 64 * 1024
const TAIL = 300
const STATUS_CAP = 60

// oxlint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[A-Za-z]|\(B)/g

/** The worktree's values a badge's URL and commands can hold. */
export const badgeContext = worktreeCommandContext

const fill = (template: string, ctx: CommandContext, url: string | null) => substituteCommand(template, ctx).split('{url}').join(url ?? '')

function seconds(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return ms === 60_000 ? 'a minute' : `${ms / 60_000} minutes`
  return ms % 1000 ? `${ms}ms` : `${ms / 1000} seconds`
}

/** The end of what a command said, for a message. */
function said(result: ShellResult): string {
  const text = (result.stderr.trim() || result.stdout.trim()).replace(ANSI, '')
  return text.length > TAIL ? `…${text.slice(-TAIL)}` : text
}

function shell(command: string, ctx: CommandContext, url: string | null, worktree: Pick<Worktree, 'path'>, runner: BadgeRunner, timeoutMs: number) {
  return runFilled(fill(command, ctx, url), ctx, url, worktree, runner, timeoutMs)
}

/** Runs a command whose values are already in, handing each chunk it puts out to `onOutput`. */
function runFilled(command: string, ctx: CommandContext, url: string | null, worktree: Pick<Worktree, 'path'>, runner: BadgeRunner, timeoutMs: number, onOutput?: (text: string) => void) {
  return runShell(command, {
    cwd: worktree.path,
    env: { ...scrubbedEnv(runner.env), ...commandEnv(ctx), GOUDA_URL: url ?? '' },
    processes: runner.processes,
    timeoutMs,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    onStdout: onOutput,
    onStderr: onOutput,
  })
}

/** Why a command that didn't exit 0 failed, starting from `what`, as in "The link command". */
function failure(what: string, result: ShellResult, timeoutMs: number): string {
  if (result.timedOut) return `${what} didn’t finish within ${seconds(timeoutMs)}.`
  const tail = said(result)
  return `${what} exited with code ${result.code}.${tail ? ` ${tail}` : ''}`
}

/** Where the badge links in the worktree, or why it has no link there. */
export async function badgeLink(badge: Badge, ctx: CommandContext, worktree: Pick<Worktree, 'path'>, runner: BadgeRunner): Promise<{ url: string | null; error: string | null }> {
  if (badge.linkKind === 'none') return { url: null, error: null }
  if (badge.linkKind === 'url') {
    const url = fill(badge.link, ctx, null)
    return previewableUrl(url) ? { url, error: null } : { url: null, error: `${url} isn’t a URL a badge can link to.` }
  }
  const result = await shell(badge.link, ctx, null, worktree, runner, runner.timeouts.commandMs)
  if (result.code !== 0 || result.timedOut) return { url: null, error: failure('The link command', result, runner.timeouts.commandMs) }
  const url = urlInOutput(result.stdout)
  return url ? { url, error: null } : { url: null, error: 'The link command printed no http or https URL.' }
}

const UP: BadgeStatus = { text: 'up', tone: 'success' }
const DOWN: BadgeStatus = { text: 'down', tone: 'error' }

/** Whether `url` answers with a status below 400, not following redirects. */
async function answers(url: string, timeoutMs: number): Promise<{ status: BadgeStatus; detail: string }> {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    await response.body?.cancel()
    return { status: response.status < 400 ? UP : DOWN, detail: `It answered ${response.status}.` }
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') return { status: DOWN, detail: `It didn’t answer within ${seconds(timeoutMs)}.` }
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : error instanceof Error ? error.message : String(error)
    return { status: DOWN, detail: `It couldn’t be reached: ${cause}` }
  }
}

const capped = (text: string) => (text.length > STATUS_CAP ? `${text.slice(0, STATUS_CAP - 1)}…` : text)

/**
 * What a status command says: its last line, green when it exits 0 and red when not, or a `{"text": …, "tone": …}`
 * last line, which says both. With nothing printed, it's up or down.
 */
export function statusOf(result: ShellResult, timeoutMs: number): { status: BadgeStatus; detail: string | null } {
  const failed = result.code !== 0 || result.timedOut
  const detail = failed ? failure('The status command', result, timeoutMs) : null
  if (result.timedOut) return { status: { text: 'timed out', tone: 'error' }, detail }
  const last = result.stdout.replace(ANSI, '').trim().split('\n').at(-1)!.trim()
  const tone: BadgeTone = failed ? 'error' : 'success'
  if (last.startsWith('{')) {
    try {
      const said = JSON.parse(last) as { text?: unknown; tone?: unknown }
      const text = typeof said.text === 'string' && said.text.trim() ? capped(said.text.trim()) : null
      const toned = BADGE_TONES.includes(said.tone as BadgeTone) ? (said.tone as BadgeTone) : tone
      if (text) return { status: { text, tone: toned }, detail }
    } catch {
      // Not JSON after all, so the line is the text.
    }
  }
  return { status: last ? { text: capped(last), tone } : failed ? DOWN : UP, detail }
}

/** Where the badge links in the worktree, and its status there. */
export async function badgeState(badge: Badge, ctx: CommandContext, worktree: Worktree, runner: BadgeRunner): Promise<BadgeState> {
  const link = await badgeLink(badge, ctx, worktree, runner)
  if (badge.check === 'none') return { url: link.url, status: null, detail: link.error }
  if (badge.check === 'link') return link.url ? { url: link.url, ...(await answers(link.url, runner.timeouts.answerMs)) } : { url: null, status: DOWN, detail: link.error }
  const result = await shell(badge.checkCommand, ctx, link.url, worktree, runner, runner.timeouts.commandMs)
  const said = statusOf(result, runner.timeouts.commandMs)
  return { url: link.url, status: said.status, detail: said.detail ?? link.error }
}

const SHELL_SAFE = /^[A-Za-z0-9_./:=@%+,-]+$/

/** `text` as one word for the shell: as it is when nothing in it is special, and single-quoted when something is. */
export const shellWord = (text: string): string => (SHELL_SAFE.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`)

/** What each of the action's params is to be: what it was given, or its default. Refuses a value a param can't take. */
export function paramValues(action: BadgeAction, given: unknown): BadgeParamValues {
  if (given != null && (typeof given !== 'object' || Array.isArray(given))) throw badRequest('invalid_params', 'Send params as { name: value }.')
  const sent = (given ?? {}) as Record<string, unknown>
  const extra = Object.keys(sent).find((name) => !action.params.some((each) => each.name === name))
  if (extra) throw badRequest('invalid_params', `${action.label} has no ${extra} param.`)
  return Object.fromEntries(action.params.map((each) => {
    const value = sent[each.name] ?? each.default
    if (each.type === 'boolean') {
      if (typeof value !== 'boolean') throw badRequest('invalid_params', `${each.label} is ticked or not.`)
      return [each.name, value]
    }
    if (typeof value !== 'string') throw badRequest('invalid_params', `${each.label} is text.`)
    if (each.choices && !each.choices.includes(value)) throw badRequest('invalid_params', `${each.label} is one of ${each.choices.join(', ')}.`)
    if (each.required && !value.trim()) throw badRequest('invalid_params', `${each.label} needs a value.`)
    return [each.name, value]
  }))
}

const PARAM = /\{([a-z][a-z0-9_]*)\}/g

/**
 * `text` with each of the action's `{param}` filled in: text quoted for the shell in a command, and left out when it's
 * empty, and a boolean as its flag or nothing.
 */
function withParams(text: string, params: readonly BadgeParam[], values: BadgeParamValues, forShell: boolean): string {
  return text.replace(PARAM, (match, name: string) => {
    const found = params.find((each) => each.name === name)
    if (!found) return match
    const value = values[name]!
    if (found.type === 'boolean') return found.flag == null ? String(value) : value ? found.flag : ''
    return forShell && value ? shellWord(value as string) : (value as string)
  })
}

/** Starts a workflow action's workflow in the worktree, its text inputs holding the worktree's values, the badge's link and the params. */
async function startWorkflow(badge: Badge, action: Extract<BadgeAction, { workflow: string }>, ctx: CommandContext, worktree: Worktree, runner: BadgeRunner, values: BadgeParamValues): Promise<BadgeActionResult> {
  const what = `${badge.label}: ${action.label}`
  if (!runner.workflows) return { ok: false, error: `${what} starts a workflow, and workflows can’t run here.` }
  const linked = Object.values(action.inputs).some((value) => typeof value === 'string' && value.includes('{url}'))
  const url = linked ? (await badgeLink(badge, ctx, worktree, runner)).url : null
  const input = (value: BadgeInput): BadgeInput => {
    if (typeof value !== 'string') return value
    const whole = /^\{([a-z][a-z0-9_]*)\}$/.exec(value)?.[1]
    if (whole && Object.hasOwn(values, whole)) return values[whole]!
    return withParams(fill(value, ctx, url), action.params, values, false)
  }
  const inputs = Object.fromEntries(Object.entries(action.inputs).map(([name, value]) => [name, input(value)]))
  try {
    return { ok: true, error: null, runId: await runner.workflows.start(worktree.id, action.workflow, inputs, worktree.prNumber ?? null) }
  } catch (error) {
    return { ok: false, error: `${what} couldn’t start ${action.workflow}. ${messageOf(error)}` }
  }
}

/**
 * Runs one of the badge's actions in the worktree with its params' `values`: its command, with the badge's link in
 * `{url}` when it has one, or its workflow.
 */
export async function runBadgeAction(badge: Badge, action: BadgeAction, ctx: CommandContext, worktree: Worktree, runner: BadgeRunner, values: BadgeParamValues = {}): Promise<BadgeActionResult> {
  if ('workflow' in action) return startWorkflow(badge, action, ctx, worktree, runner, values)
  const { url } = await badgeLink(badge, ctx, worktree, runner)
  const command = withParams(fill(action.command, ctx, url), action.params, values, true)
  const log = runner.logs?.start(worktree.id, badge.label, action.label, command)
  const result = await runFilled(command, ctx, url, worktree, runner, runner.timeouts.actionMs, log && ((text) => runner.logs!.output(log, text)))
  const error = result.code === 0 && !result.timedOut ? null : failure(`${badge.label}: ${action.label}`, result, runner.timeouts.actionMs)
  if (log) runner.logs!.end(log, error)
  return { ok: error == null, error }
}
