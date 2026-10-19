import type { Worktree } from '@gouda/protocol/domain.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import type { StepKindContribution } from '../../contract.ts'

export const CHECKOUT_KIND = 'gouda:checkout-pr'

/** What a checkout step hands on: the pull request's worktree, and whether the step made it. */
export type CheckoutOutput = { worktreeId: string; name: string; branch: string; created: boolean }

export type CheckoutServices = {
  worktrees: { get(id: string): Worktree }
  /** The ready worktree with the project's pull request, checked out first when none has it, and whether it's new. */
  pullWorktree(projectId: string, number: number): Promise<{ worktree: Worktree; created: boolean }>
}

const CHECKOUT_OUTPUT_SCHEMA = {
  type: 'object',
  properties: { worktreeId: { type: 'string' }, name: { type: 'string' }, branch: { type: 'string' }, created: { type: 'boolean' } },
  required: ['worktreeId', 'name', 'branch', 'created'],
}

/**
 * `gouda:checkout-pr`: the worktree with pull request `pr` in the run's project, checked out when none has it.
 * A Run a workflow step can run its child there by reading the worktree from this step's output.
 * `services` is null until the plugin inits, and stays null without GitHub.
 */
export function checkoutStep(services: () => CheckoutServices | null): StepKindContribution {
  return {
    describe: {
      label: 'Check out pull request',
      description: 'Check a pull request out into a worktree, or find the one that has it.',
      icon: 'pr',
      slotless: true,
      fields: [
        { id: 'pr', label: 'Pull request', type: 'text', required: true, templates: true, placeholder: '${inputs.pr_number}', hint: 'The number of the pull request to check out.' },
      ],
      output: {
        description: 'The pull request’s worktree, by id, name and branch, and whether this step checked it out. A Run a workflow step can run its child there.',
        schema: CHECKOUT_OUTPUT_SCHEMA,
      },
    },
    handler: async (ctx) => {
      const ready = services()
      if (!ready) return { status: 'failed', error: 'Checking out a pull request needs GitHub.' }
      const written = typeof ctx.def.with?.pr === 'string' ? ctx.def.with.pr.trim().replace(/^#/, '') : ''
      const number = Number(written)
      if (!written || !Number.isSafeInteger(number) || number <= 0) return { status: 'failed', error: `'${written}' isn't a pull request number.` }
      let found
      try {
        found = await ready.pullWorktree(ready.worktrees.get(ctx.worktreeId).projectId, number)
      } catch (error) {
        return { status: 'failed', error: `Couldn't check out #${number}: ${messageOf(error)}` }
      }
      const { worktree, created } = found
      return {
        status: 'done',
        structured: { worktreeId: worktree.id, name: worktree.name, branch: worktree.branch, created } satisfies CheckoutOutput,
        result: created ? `Checked #${number} out into ${worktree.name}.` : `#${number} is in ${worktree.name}.`,
      }
    },
  }
}
