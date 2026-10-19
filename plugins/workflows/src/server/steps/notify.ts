import type { EventBus } from '@gouda/server/events.ts'
import type { StepKindContribution, WorkflowNotifyNotice } from '../../contract.ts'

type NotifyConfig = { title?: unknown; body?: unknown }

/** `gouda:notify`: a notice about the step's worktree, which the app shows. `events` is undefined until the plugin inits. */
export function notifyStep(events: () => EventBus | undefined): StepKindContribution {
  return {
    describe: {
      label: 'Notify',
      description: 'Show a notification about the worktree. Clicking it takes you there.',
      icon: 'bell',
      slotless: true,
      fields: [
        { id: 'title', label: 'Title', type: 'text', required: true, templates: true, placeholder: 'Review ready for #${inputs.pr_number}' },
        { id: 'body', label: 'Body', type: 'textarea', templates: true },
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
      const bus = events()
      if (!bus) return { status: 'failed', error: 'The workflows plugin has not started.' }
      bus.publish('workflows:notice', { worktreeId: ctx.worktreeId, runId: ctx.run.id, stepId: ctx.def.id, kind: 'notify', title, message: body } satisfies WorkflowNotifyNotice)
      return { status: 'done', structured: { title, body } }
    },
  }
}
