import type { EventBus } from '@gouda/server/events.ts'
import type { ServiceContext } from '@gouda/server/service.ts'
import type { StepKindContribution, WorkflowNotifyNotice } from '../../contract.ts'

type NotifyConfig = { title?: unknown; body?: unknown; worktree?: unknown }

export type NotifyServices = { events: EventBus; worktrees: Pick<ServiceContext['worktrees'], 'get'> }

/**
 * `gouda:notify`: a notice about the step's worktree, or another of the project's that it names, which the app shows.
 * `services` is undefined until the plugin inits.
 */
export function notifyStep(services: () => NotifyServices | undefined): StepKindContribution {
  return {
    describe: {
      label: 'Notify',
      description: 'Show a notification about the worktree. Clicking it takes you there.',
      icon: 'bell',
      slotless: true,
      fields: [
        { id: 'title', label: 'Title', type: 'text', required: true, templates: true, placeholder: 'Review ready for #${inputs.pr_number}' },
        { id: 'body', label: 'Body', type: 'textarea', templates: true },
        { id: 'worktree', label: 'Worktree', type: 'text', templates: true, placeholder: '${steps.checkout.output.worktreeId}', hint: "The id of the worktree it's about, such as one an earlier step checked out. The step's own when blank." },
      ],
      output: {
        description: 'The title and body it showed. Gouda shows it in the app while you are looking, and as a macOS notification while you are not.',
        schema: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } }, required: ['title', 'body'] },
      },
    },
    handler: async (ctx) => {
      const config = (ctx.def.with ?? {}) as NotifyConfig
      const title = typeof config.title === 'string' ? config.title.trim() : ''
      const body = typeof config.body === 'string' ? config.body.trim() : ''
      if (!title) return { status: 'failed', error: 'This step has no title.' }
      const ready = services()
      if (!ready) return { status: 'failed', error: 'The workflows plugin has not started.' }
      const named = typeof config.worktree === 'string' ? config.worktree.trim() : ''
      const worktreeId = named || ctx.worktreeId
      if (named && !sameProject(ready, ctx.worktreeId, named)) return { status: 'failed', error: `'${named}' isn't a worktree in this project.` }
      ready.events.publish('workflows:notice', { worktreeId, runId: ctx.run.id, stepId: ctx.def.id, kind: 'notify', title, message: body } satisfies WorkflowNotifyNotice)
      return { status: 'done', structured: { title, body } }
    },
  }
}

function sameProject({ worktrees }: NotifyServices, own: string, named: string): boolean {
  try {
    return worktrees.get(named).projectId === worktrees.get(own).projectId
  } catch {
    return false
  }
}
