import type { Worktree } from '@gouda/protocol/domain.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import type { StepKindContribution, WorkflowRun, WorkflowStep } from '../../contract.ts'

export const ARCHIVE_KIND = 'gouda:archive-worktree'

/** What an archive step hands on. `deferred` says the worktree waits for the run to finish, and `force` how it's archived then. */
export type ArchiveOutput = { archived: boolean; deferred: boolean; worktreeId: string | null; force: boolean }

export type ArchiveServices = {
  worktrees: { get(id: string): Worktree; list(projectId: string): Worktree[] }
  uncommitted(worktree: Worktree): Promise<number>
  archive(worktreeId: string, force: boolean): Promise<unknown>
  /** The worktrees the run's tree works in, which archiving now would stop it in. */
  inTree(run: WorkflowRun): ReadonlySet<string>
}

type ArchiveConfig = { pr?: unknown; force?: unknown }

const ARCHIVE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: { archived: { type: 'boolean' }, deferred: { type: 'boolean' }, worktreeId: { type: ['string', 'null'] }, force: { type: 'boolean' } },
  required: ['archived', 'deferred', 'worktreeId', 'force'],
}

/**
 * `gouda:archive-worktree`: archives the worktree with pull request `pr` in the run's project, or the step's own without one.
 * Archiving a worktree stops the runs in it, so one this run's tree works in waits until the run finishes done.
 * `services` is null until the plugin inits.
 */
export function archiveStep(services: () => ArchiveServices | null): StepKindContribution {
  return {
    describe: {
      label: 'Archive worktree',
      description: 'Archive the worktree with a pull request, or this one once the run finishes.',
      icon: 'archive',
      slotless: true,
      fields: [
        { id: 'pr', label: 'Pull request', type: 'text', templates: true, placeholder: '${inputs.pr_number}', hint: 'The number of the pull request whose worktree to archive. Empty for the worktree this step works in.' },
        { id: 'force', label: 'Force', type: 'boolean', hint: 'Archive even with uncommitted changes, which are lost.' },
      ],
      output: {
        description: 'Whether it archived the worktree, or left it to be archived when the run finishes done, and which worktree. Nothing is archived when no worktree has the pull request.',
        schema: ARCHIVE_OUTPUT_SCHEMA,
      },
    },
    handler: async (ctx) => {
      const ready = services()
      if (!ready) return { status: 'failed', error: 'The workflows plugin has not started.' }
      const config = (ctx.def.with ?? {}) as ArchiveConfig
      const force = config.force === true
      const own = ready.worktrees.get(ctx.worktreeId)
      const written = typeof config.pr === 'string' ? config.pr.trim().replace(/^#/, '') : ''
      let target = own
      if (written) {
        const number = Number(written)
        if (!Number.isSafeInteger(number) || number <= 0) return { status: 'failed', error: `'${written}' isn't a pull request number.` }
        const found = ready.worktrees.list(own.projectId).find((worktree) => worktree.prNumber === number && worktree.archivedAt == null && !worktree.isPrimary)
        if (!found) return { status: 'done', structured: { archived: false, deferred: false, worktreeId: null, force } satisfies ArchiveOutput, result: `No worktree has pull request #${number}.` }
        target = found
      }
      if (target.isPrimary) return { status: 'failed', error: `${target.name} is the project folder, so it stays.` }
      if (!force) {
        const changes = await ready.uncommitted(target)
        if (changes) return { status: 'failed', error: `${target.name} has ${changes} uncommitted ${changes === 1 ? 'change' : 'changes'}. Tick Force to archive it anyway.` }
      }
      if (ready.inTree(ctx.run).has(target.id)) {
        return { status: 'done', structured: { archived: false, deferred: true, worktreeId: target.id, force } satisfies ArchiveOutput, result: `${target.name} is archived once the run finishes.` }
      }
      try {
        await ready.archive(target.id, force)
      } catch (error) {
        return { status: 'failed', error: `Couldn't archive ${target.name}: ${messageOf(error)}` }
      }
      return { status: 'done', structured: { archived: true, deferred: false, worktreeId: target.id, force } satisfies ArchiveOutput, result: `Archived ${target.name}.` }
    },
  }
}

/** The worktrees a finished run's tree left to be archived, each once, forced if any step asked. */
export function deferredArchives(steps: readonly WorkflowStep[]): Map<string, boolean> {
  const wanted = new Map<string, boolean>()
  for (const step of steps) {
    const output = step.structured as Partial<ArchiveOutput> | null
    if (step.kind !== ARCHIVE_KIND || step.status !== 'done' || !output?.deferred || !output.worktreeId) continue
    wanted.set(output.worktreeId, wanted.get(output.worktreeId) === true || output.force === true)
  }
  return wanted
}
