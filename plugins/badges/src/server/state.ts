import type { CommandContext } from '@gouda/core/command/context.ts'
import { commandEnv, substituteCommand } from '@gouda/core/command/template.ts'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { previewableUrl, urlInOutput } from '@gouda/plugin-preview/server/home.ts'
import { scrubbedEnv } from '@gouda/server/child-env.ts'
import { runShell, type ShellResult } from '@gouda/server/exec.ts'
import type { ProcessRegistry } from '@gouda/server/processes.ts'
import type { Badge, BadgeAction, BadgeActionResult, BadgeState } from '../contract.ts'

export type BadgeTimeouts = {
  /** How long a link or check command may run. */
  commandMs: number
  /** How long a link has to answer a check. */
  answerMs: number
  /** How long an action may run. */
  actionMs: number
}

export const DEFAULT_TIMEOUTS: BadgeTimeouts = { commandMs: 15_000, answerMs: 10_000, actionMs: 120_000 }

export type BadgeRunner = { env: NodeJS.ProcessEnv; processes?: ProcessRegistry; timeouts: BadgeTimeouts }

const MAX_OUTPUT_BYTES = 64 * 1024
const TAIL = 300

// oxlint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-9;?]*[A-Za-z]|\(B)/g

/** The worktree's values a badge's URL and commands can hold. */
export function badgeContext(project: Project, worktree: Worktree): CommandContext {
  const pr = worktree.prNumber
  return {
    branch: worktree.branch,
    path: worktree.path,
    repo_path: project.repoPath,
    color: project.colour,
    pr_number: pr ? String(pr) : '',
    pr_url: pr && project.githubRepo ? `https://github.com/${project.githubRepo}/pull/${pr}` : '',
    repo: project.githubRepo ?? '',
    base: project.defaultBranch,
  }
}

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
  return runShell(fill(command, ctx, url), {
    cwd: worktree.path,
    env: { ...scrubbedEnv(runner.env), ...commandEnv(ctx), GOUDA_URL: url ?? '' },
    processes: runner.processes,
    timeoutMs,
    maxOutputBytes: MAX_OUTPUT_BYTES,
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

/** Whether `url` answers with a status below 400, not following redirects. */
async function answers(url: string, timeoutMs: number): Promise<{ up: boolean; detail: string }> {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    await response.body?.cancel()
    return { up: response.status < 400, detail: `It answered ${response.status}.` }
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') return { up: false, detail: `It didn’t answer within ${seconds(timeoutMs)}.` }
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : error instanceof Error ? error.message : String(error)
    return { up: false, detail: `It couldn’t be reached: ${cause}` }
  }
}

/** Where the badge links in the worktree, and whether it's up, by its check. */
export async function badgeState(badge: Badge, ctx: CommandContext, worktree: Worktree, runner: BadgeRunner): Promise<BadgeState> {
  const link = await badgeLink(badge, ctx, worktree, runner)
  if (badge.check === 'none') return { url: link.url, up: null, detail: link.error }
  if (badge.check === 'link') return link.url ? { url: link.url, ...(await answers(link.url, runner.timeouts.answerMs)) } : { url: null, up: false, detail: link.error }
  const result = await shell(badge.checkCommand, ctx, link.url, worktree, runner, runner.timeouts.commandMs)
  if (result.code === 0 && !result.timedOut) return { url: link.url, up: true, detail: said(result).split('\n').at(-1) || null }
  return { url: link.url, up: false, detail: failure('The check', result, runner.timeouts.commandMs) }
}

/** Runs one of the badge's actions in the worktree, with its link in `{url}` when it has one. */
export async function runBadgeAction(badge: Badge, action: BadgeAction, ctx: CommandContext, worktree: Worktree, runner: BadgeRunner): Promise<BadgeActionResult> {
  const { url } = await badgeLink(badge, ctx, worktree, runner)
  const result = await shell(action.command, ctx, url, worktree, runner, runner.timeouts.actionMs)
  if (result.code === 0 && !result.timedOut) return { ok: true, error: null }
  return { ok: false, error: failure(`${badge.label}: ${action.label}`, result, runner.timeouts.actionMs) }
}
