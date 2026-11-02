import type { NotesPlugin } from '@gouda/plugin-notes/server/plugin.ts'
import type { WorkflowRunStatus } from '../../contract.ts'
import type { RunRecord } from '../store.ts'

export type HandoffNotes = Pick<NotesPlugin, 'append' | 'setIncluded' | 'remove'>

type HandoffRun = Pick<RunRecord, 'id' | 'worktreeId' | 'name'>

/**
 * The run's handoff note in its worktree: each step's handoff under the step's name, given to Claude
 * while the run is live. A run that's done takes its note with it. One that can still be retried sets it
 * aside, for the notes' sweep to clear, and a retry gives it back. The note is a record, so failing to
 * write it never fails the run.
 */
export function handoffNotes(notes: HandoffNotes | undefined) {
  const slug = (run: HandoffRun) => `workflow-handoffs-${run.id}`
  return {
    async write(run: HandoffRun, stepName: string, text: string): Promise<void> {
      await notes?.append(run.worktreeId, slug(run), `## ${stepName}\n${text}`, { title: `Workflow handoffs · ${run.name}`, author: 'workflow', kind: 'handoff' })
        .catch(() => {})
    },
    async finish(run: HandoffRun, status: WorkflowRunStatus): Promise<void> {
      await (status === 'done' ? notes?.remove(run.worktreeId, slug(run)) : notes?.setIncluded(run.worktreeId, slug(run), false))?.catch(() => {})
    },
    async resume(run: HandoffRun): Promise<void> {
      await notes?.setIncluded(run.worktreeId, slug(run), true).catch(() => {})
    },
  }
}

export type Handoffs = ReturnType<typeof handoffNotes>
