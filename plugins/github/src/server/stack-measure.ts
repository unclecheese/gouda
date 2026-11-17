// Measure across the stack: the project's measure command run on each branch of a stack, so a jump from one branch to
// the next shows which brought the cost in.
import { randomUUID } from 'node:crypto'
import type { CommandContext } from '@gouda/core/command/context.ts'
import { commandEnv, substituteCommand } from '@gouda/core/command/template.ts'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import { scrubbedEnv } from '@gouda/server/child-env.ts'
import type { Database } from '@gouda/server/db.ts'
import { runShell } from '@gouda/server/exec.ts'
import { badRequest, conflict } from '@gouda/server/http.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { MeasuredBranch, PrStack, StackMeasureRun, StackMeasureSettings } from '../contract.ts'
import { median, movesOf, rounded, signed } from '../measure.ts'

/** A project's title bar badges, whose links a measure command can be run against. */
export type BadgeLinks = {
  /** Where the badge links for `context`, its link command run in `cwd`, or why it has no link there. */
  link(projectId: string, badgeId: string, context: CommandContext, cwd: string): Promise<{ url: string | null; error: string | null }>
  /** The badge's label, or null when the project has no such badge. */
  label(projectId: string, badgeId: string): Promise<string | null>
}

export const DEFAULT_MEASURE: StackMeasureSettings = { command: '', unit: 'ms', samples: 5, badgeId: null }
const MAX_SAMPLES = 20
const KEPT_RUNS = 20
const TAIL = 300
const NUMBER = /-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi

/** The settings in a request, refusing ones Gouda can't run. */
export function parseMeasureSettings(body: unknown): StackMeasureSettings {
  const raw = (body ?? {}) as Record<string, unknown>
  const command = typeof raw.command === 'string' ? raw.command.trim() : ''
  const unit = typeof raw.unit === 'string' ? raw.unit.trim() : ''
  const samples = raw.samples
  const badgeId = typeof raw.badgeId === 'string' && raw.badgeId ? raw.badgeId : null
  if (command.length > 2000) throw badRequest('invalid_measure', 'The measure command is longer than Gouda keeps.')
  if (unit.length > 12) throw badRequest('invalid_measure', 'Keep the unit to a few letters, such as ms.')
  if (typeof samples !== 'number' || !Number.isInteger(samples) || samples < 1 || samples > MAX_SAMPLES) {
    throw badRequest('invalid_measure', `Take between 1 and ${MAX_SAMPLES} samples of each branch.`)
  }
  return { command, unit, samples, badgeId }
}

/** The last number a command printed, which is its sample, or null when it printed none. */
export function sampleOf(output: string): number | null {
  const found = output.match(NUMBER)?.at(-1)
  return found == null ? null : Number(found)
}

type Deps = Pick<ServiceContext, 'env' | 'projects' | 'events' | 'processes'> & {
  db: Database
  /** The live worktree and the stack its branch is an open member of. Throws `not_stacked` when it's on none. */
  place(worktreeId: string): { worktree: Worktree; stack: PrStack }
  badges?: BadgeLinks
  sampleTimeoutMs: number
  now(): number
}

/** A run under way: what it has so far, how to stop it, and when it ends. */
type Running = { run: StackMeasureRun; stop: AbortController; done: Promise<StackMeasureRun> }

export class StackMeasure {
  readonly #deps: Deps
  readonly #running = new Map<string, Running>()

  constructor(deps: Deps) {
    this.#deps = deps
  }

  settings(projectId: string): StackMeasureSettings {
    const row = this.#deps.db.get<{ settings: string }>('SELECT settings FROM stack_measure_settings WHERE project_id = ?', projectId)
    return row ? { ...DEFAULT_MEASURE, ...(JSON.parse(row.settings) as Partial<StackMeasureSettings>) } : { ...DEFAULT_MEASURE }
  }

  saveSettings(projectId: string, body: unknown): StackMeasureSettings {
    const settings = parseMeasureSettings(body)
    this.#deps.db.run('INSERT INTO stack_measure_settings (project_id, settings) VALUES (?, ?) ON CONFLICT(project_id) DO UPDATE SET settings = excluded.settings', projectId, JSON.stringify(settings))
    return settings
  }

  /** The runs of the worktree's stack, newest first, the one under way included. */
  runs(worktreeId: string): StackMeasureRun[] {
    const { worktree, stack } = this.#deps.place(worktreeId)
    const running = this.#running.get(key(worktree.projectId, stack.id))
    const kept = this.#deps.db
      .all<{ run: string }>('SELECT run FROM stack_measure_runs WHERE project_id = ? AND stack_id = ? ORDER BY started_at DESC LIMIT ?', worktree.projectId, stack.id, KEPT_RUNS)
      .map((row) => JSON.parse(row.run) as StackMeasureRun)
    return running ? [running.run, ...kept] : kept
  }

  /** Starts measuring the worktree's stack, or joins the run under way, and answers with it as it starts. */
  async start(worktreeId: string, options: { samples?: number } = {}): Promise<StackMeasureRun> {
    return (await this.#begin(worktreeId, options)).run
  }

  /** Measures the worktree's stack, joining the run under way, and answers once it's done. */
  async measure(worktreeId: string, options: { samples?: number } = {}): Promise<StackMeasureRun> {
    return (await this.#begin(worktreeId, options)).done
  }

  /** Stops the worktree's stack's run, keeping what it measured. */
  stop(worktreeId: string): void {
    const { worktree, stack } = this.#deps.place(worktreeId)
    this.#running.get(key(worktree.projectId, stack.id))?.stop.abort()
  }

  async drain(): Promise<void> {
    for (const running of this.#running.values()) running.stop.abort()
    await Promise.all([...this.#running.values()].map((running) => running.done))
  }

  async #begin(worktreeId: string, options: { samples?: number }): Promise<Running> {
    const { worktree, stack } = this.#deps.place(worktreeId)
    const settings = this.settings(worktree.projectId)
    const against = settings.badgeId ? await this.#deps.badges?.label(worktree.projectId, settings.badgeId).catch(() => null) : null
    const at = key(worktree.projectId, stack.id)
    const already = this.#running.get(at)
    if (already) return already
    if (!settings.command) throw conflict('no_measure_command', 'Set a measure command in Project settings › Stacks first.')
    const project = this.#deps.projects.get(worktree.projectId)
    const run: StackMeasureRun = {
      id: randomUUID(),
      projectId: project.id,
      stackId: stack.id,
      worktreeId: worktree.id,
      startedAt: this.#deps.now(),
      finishedAt: null,
      state: 'running',
      command: settings.command,
      unit: settings.unit,
      samples: Math.min(MAX_SAMPLES, Math.max(1, options.samples ?? settings.samples)),
      against: against ?? null,
      branches: stack.members.filter((member) => !member.merged).map((member) => ({ branch: member.branch, pr: member.pr, url: null, samples: [], median: null, error: null })),
    }
    const stop = new AbortController()
    const running: Running = { run, stop, done: Promise.resolve(run) }
    this.#running.set(at, running)
    running.done = this.#measure(run, project, worktree, settings.badgeId, stop.signal).finally(() => this.#running.delete(at))
    return running
  }

  async #measure(run: StackMeasureRun, project: Project, worktree: Worktree, badgeId: string | null, signal: AbortSignal): Promise<StackMeasureRun> {
    const announce = () => this.#deps.events.publish('github:stack-measure', structuredClone(run))
    announce()
    const contexts = new Map(run.branches.map((branch) => [branch, contextFor(project, worktree, branch)]))
    const { badges } = this.#deps
    if (badgeId && badges) {
      for (const branch of run.branches) {
        if (signal.aborted) break
        const link = await badges.link(project.id, badgeId, contexts.get(branch)!, worktree.path).catch((error: unknown) => ({ url: null, error: String(error) }))
        branch.url = link.url
        if (!link.url) branch.error = `${run.against ?? 'The badge'} has no link here. ${link.error ?? ''}`.trim()
      }
      announce()
    }
    // The first sample of each branch warms it up, and is left out.
    for (let round = 0; round <= run.samples && !signal.aborted; round++) {
      for (const branch of run.branches) {
        if (branch.error || signal.aborted) continue
        const sample = await this.#sample(run.command, contexts.get(branch)!, branch.url, worktree, signal)
        if (signal.aborted) break
        if (typeof sample === 'string') branch.error = sample
        else if (round > 0) {
          branch.samples.push(sample)
          branch.median = median(branch.samples)
        }
        if (round > 0 || typeof sample === 'string') announce()
      }
    }
    run.state = signal.aborted ? 'stopped' : 'done'
    run.finishedAt = this.#deps.now()
    this.#keep(run)
    announce()
    return run
  }

  /** One sample of a branch: the number the command printed, or why there isn't one. */
  async #sample(command: string, context: CommandContext, url: string | null, worktree: Worktree, signal: AbortSignal): Promise<number | string> {
    const result = await runShell(substituteCommand(command, context).split('{url}').join(url ?? ''), {
      cwd: worktree.path,
      env: { ...scrubbedEnv(this.#deps.env), ...commandEnv(context), GOUDA_URL: url ?? '' },
      processes: this.#deps.processes,
      timeoutMs: this.#deps.sampleTimeoutMs,
      signal,
    })
    if (result.timedOut) return `The command didn’t finish within ${Math.round(this.#deps.sampleTimeoutMs / 1000)} seconds.`
    const said = (result.stderr.trim() || result.stdout.trim()).slice(-TAIL)
    if (result.code !== 0) return `The command exited with code ${result.code}.${said ? ` ${said}` : ''}`
    return sampleOf(result.stdout) ?? `The command printed no number.${said ? ` ${said}` : ''}`
  }

  #keep(run: StackMeasureRun): void {
    const { db } = this.#deps
    db.transaction(() => {
      db.run('INSERT INTO stack_measure_runs (id, project_id, stack_id, started_at, run) VALUES (?, ?, ?, ?, ?)', run.id, run.projectId, run.stackId, run.startedAt, JSON.stringify(run))
      db.run(
        'DELETE FROM stack_measure_runs WHERE project_id = ? AND stack_id = ? AND id NOT IN (SELECT id FROM stack_measure_runs WHERE project_id = ? AND stack_id = ? ORDER BY started_at DESC LIMIT ?)',
        run.projectId, run.stackId, run.projectId, run.stackId, KEPT_RUNS,
      )
    })
  }
}

const key = (projectId: string, stackId: string) => `${projectId}#${stackId}`

/** A run as Claude reads it: each branch's median bottom first, how it moved from the branch below, and the biggest move. */
export function measureSummary(run: StackMeasureRun): string {
  const measured = run.branches.filter((branch) => branch.median != null)
  const { moves, biggest } = movesOf(run)
  const unit = run.unit ? `, in ${run.unit}` : ''
  const lines = measured.map((branch, i) => {
    const name = `${i + 1}. ${branch.branch}${branch.pr == null ? '' : ` (#${branch.pr})`}`
    const [low, high] = [Math.min(...branch.samples), Math.max(...branch.samples)]
    const spread = high > low ? ` (${rounded(low)} to ${rounded(high)})` : ''
    const move = moves.find((each) => each.branch === branch)
    const change = move ? `, ${signed(move.by)}${move.percent == null ? '' : ` (${signed(move.percent)}%)`} on ${move.from.branch}` : ''
    return `${name}: ${rounded(branch.median!)}${spread}${change}${move && move === biggest ? '. The biggest change.' : ''}`
  })
  const missed = run.branches.filter((branch) => branch.error)
  return [
    `Measured \`${run.command}\`${run.against ? ` against ${run.against}` : ''}: a warm-up, then ${run.samples} sample${run.samples === 1 ? '' : 's'} of each branch${unit}.${run.state === 'stopped' ? ' It was stopped before it finished.' : ''}`,
    ...(lines.length ? ['Medians, bottom first:', ...lines] : ['No branch could be measured.']),
    ...(missed.length ? ['Not measured:', ...missed.map((branch) => `- ${branch.branch}: ${branch.error}`)] : []),
  ].join('\n')
}

/** A branch's values for the command, with the stack's top worktree as where it runs. */
function contextFor(project: Project, worktree: Worktree, branch: MeasuredBranch): CommandContext {
  return {
    branch: branch.branch,
    path: worktree.path,
    repo_path: project.repoPath,
    color: project.colour,
    pr_number: branch.pr == null ? '' : String(branch.pr),
    pr_url: branch.pr != null && project.githubRepo ? `https://github.com/${project.githubRepo}/pull/${branch.pr}` : '',
    repo: project.githubRepo ?? '',
    base: project.defaultBranch,
  }
}
