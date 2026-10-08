import type { NotesPlugin } from '@gouda/plugin-notes/server/plugin.ts'
import type { RunRecord } from '../store.ts'

export type HandoffNotes = Pick<NotesPlugin, 'append' | 'setIncluded'>

type HandoffRun = Pick<RunRecord, 'id' | 'worktreeId' | 'name'>

/**
 * The run's handoff note in its worktree: each step's handoff under the step's name, given to Claude
 * while the run is live, set aside when it ends and given back when a retry brings the run back. The
 * note is a record, so failing to write it never fails the run.
 */
export function handoffNotes(notes: HandoffNotes | undefined) {
  const slug = (run: HandoffRun) => `workflow-handoffs-${run.id}`
  const location = (run: HandoffRun) => ({ scope: 'worktree', worktreeId: run.worktreeId }) as const
  return {
    async write(run: HandoffRun, stepName: string, text: string): Promise<void> {
      await notes?.append(location(run), slug(run), `## ${stepName}\n${text}`, { title: `Workflow handoffs · ${run.name}`, author: 'workflow', kind: 'handoff' })
        .catch(() => {})
    },
    async finish(run: HandoffRun): Promise<void> {
      await notes?.setIncluded(location(run), slug(run), false).catch(() => {})
    },
    async resume(run: HandoffRun): Promise<void> {
      await notes?.setIncluded(location(run), slug(run), true).catch(() => {})
    },
  }
}

export type Handoffs = ReturnType<typeof handoffNotes>
