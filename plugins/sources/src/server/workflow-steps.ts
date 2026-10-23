// The step kinds this plugin adds to workflows: changing an issue through Gouda's connection to its source, and the
// worktree an issue is worked on in, so a workflow needs no agent for either.
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { StepKindContribution, StepValidator } from '@gouda/plugin-workflows/contract.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import type { CachedSourceDetail, SourceUpdate, SourceUpdated } from '../contract.ts'

export const UPDATE_ISSUE_KIND = 'sources:update-issue'
export const ISSUE_WORKTREE_KIND = 'sources:issue-worktree'

export type IssueStepServices = {
  /** The project of the worktree a run works in. */
  projectOf(worktreeId: string): string
  /**
   * Changes the item `identifier` names in the project's sources, and posts `comment` on it once however often it's
   * retried with the same `idempotencyKey`.
   */
  update(projectId: string, identifier: string, change: SourceUpdate & { comment?: string; idempotencyKey: string }): Promise<{ item: CachedSourceDetail; updated: SourceUpdated }>
  /** The live worktree linked to the item `identifier` names, or one started for it now as the Issues section starts one. */
  worktree(projectId: string, identifier: string): Promise<{ worktree: Worktree; created: boolean; item: CachedSourceDetail }>
}

type UpdateConfig = { issue?: unknown; assignee?: unknown; state?: unknown; comment?: unknown }

const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

const ISSUE_FIELD = { id: 'issue', label: 'Issue', type: 'text', required: true, templates: true, placeholder: '${inputs.issue}', hint: 'The issue’s identifier, such as ENG-123.' } as const

const validateUpdate: StepValidator = (step, { label }) => {
  const config = (step.with ?? {}) as UpdateConfig
  return config.assignee || textOf(config.state) || textOf(config.comment) ? [] : [`${label} changes nothing. Give it an assignee, a state or a comment.`]
}

const UPDATE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    identifier: { type: 'string' },
    title: { type: 'string' },
    url: { type: 'string' },
    assignee: { type: ['string', 'null'] },
    state: { type: ['string', 'null'] },
    commented: { type: 'boolean' },
  },
  required: ['identifier', 'title', 'url', 'assignee', 'state', 'commented'],
}

/** `sources:update-issue`: assigns an issue, moves it to a state, or comments on it. `services` is null until the plugin inits. */
export function updateIssueStep(services: () => IssueStepServices | null): StepKindContribution {
  return {
    describe: {
      label: 'Update an issue',
      description: 'Assign an issue, move it to another state or comment on it, through Gouda’s connection to its source, with no agent involved.',
      icon: 'circle-dot',
      slotless: true,
      fields: [
        ISSUE_FIELD,
        {
          id: 'assignee',
          label: 'Assignee',
          type: 'select',
          options: [
            { value: 'me', label: 'Me', description: 'Whoever connected the source.' },
            { value: 'none', label: 'Nobody' },
          ],
          hint: 'Empty leaves it as it is.',
        },
        {
          id: 'state',
          label: 'State',
          type: 'text',
          templates: true,
          placeholder: 'started',
          hint: 'A kind of state, such as backlog, unstarted, started or completed, which leaves an issue already in one of that kind where it is. Or a state’s name, such as In Review. Empty leaves it as it is.',
        },
        { id: 'comment', label: 'Comment', type: 'textarea', templates: true, hint: 'Posted as whoever connected the source. Empty posts nothing.' },
      ],
      output: {
        description: 'The issue’s identifier, title and link, who it’s assigned to and its state now, and whether the step commented.',
        schema: UPDATE_OUTPUT_SCHEMA,
      },
    },
    validate: validateUpdate,
    handler: async (ctx) => {
      const ready = services()
      if (!ready) return { status: 'failed', error: 'The sources plugin has not started.' }
      const config = (ctx.def.with ?? {}) as UpdateConfig
      const identifier = textOf(config.issue)
      if (!identifier) return { status: 'failed', error: 'Say which issue to update.' }
      const assignee = config.assignee === 'me' || config.assignee === 'none' ? config.assignee : undefined
      const state = textOf(config.state)
      const comment = textOf(config.comment)
      if (!assignee && !state && !comment) return { status: 'failed', error: 'This step changes nothing. Give it an assignee, a state or a comment.' }
      let done
      try {
        done = await ready.update(ready.projectOf(ctx.run.worktreeId), identifier, { assignee, state, comment, idempotencyKey: `${ctx.run.id}:${ctx.step.stepId}` })
      } catch (error) {
        return { status: 'failed', error: `Couldn’t update ${identifier}: ${messageOf(error)}` }
      }
      const { item, updated } = done
      const now = [updated.assignee ? `assigned to ${updated.assignee}` : 'unassigned', ...(updated.state ? [updated.state] : [])].join(', ')
      return {
        status: 'done',
        structured: { identifier: item.identifier, title: item.title, url: item.url, assignee: updated.assignee, state: updated.state, commented: comment != null },
        result: `${item.identifier} is ${now}.${comment ? ' Commented on it.' : ''}`,
      }
    },
  }
}

const WORKTREE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    worktreeId: { type: 'string' },
    name: { type: 'string' },
    branch: { type: 'string' },
    created: { type: 'boolean' },
    identifier: { type: 'string' },
    title: { type: 'string' },
    url: { type: 'string' },
  },
  required: ['worktreeId', 'name', 'branch', 'created', 'identifier', 'title', 'url'],
}

/**
 * `sources:issue-worktree`: the worktree an issue is worked on in, started when there's none, named and branched for
 * it and linked to it. Later agent steps and Run a workflow steps can work there by reading its id from the output.
 */
export function issueWorktreeStep(services: () => IssueStepServices | null): StepKindContribution {
  return {
    describe: {
      label: 'Open the issue’s worktree',
      description: 'Find the worktree linked to an issue, or start one as the Issues section does: on the issue’s branch name, linked to it, with the issue in Claude’s context there.',
      icon: 'git-branch',
      slotless: true,
      fields: [ISSUE_FIELD],
      output: {
        description: 'The worktree, by id, name and branch, whether this step started it, and the issue’s identifier, title and link. An agent or Run a workflow step can work there.',
        schema: WORKTREE_OUTPUT_SCHEMA,
      },
    },
    handler: async (ctx) => {
      const ready = services()
      if (!ready) return { status: 'failed', error: 'The sources plugin has not started.' }
      const identifier = textOf((ctx.def.with as UpdateConfig | undefined)?.issue)
      if (!identifier) return { status: 'failed', error: 'Say which issue’s worktree to open.' }
      let found
      try {
        found = await ready.worktree(ready.projectOf(ctx.run.worktreeId), identifier)
      } catch (error) {
        return { status: 'failed', error: `Couldn’t open a worktree for ${identifier}: ${messageOf(error)}` }
      }
      const { worktree, created, item } = found
      return {
        status: 'done',
        structured: { worktreeId: worktree.id, name: worktree.name, branch: worktree.branch, created, identifier: item.identifier, title: item.title, url: item.url },
        result: created ? `Started ${worktree.name} for ${item.identifier}.` : `${item.identifier} is in ${worktree.name}.`,
      }
    },
  }
}
