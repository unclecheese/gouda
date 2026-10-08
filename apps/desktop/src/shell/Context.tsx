import { Show } from 'solid-js'
import type { ContextJump } from '@gouda/plugin-agents/contract/context.ts'
import { ContextView } from '@gouda/plugin-agents/client/ContextView.tsx'
import type { NoteScope } from '@gouda/plugin-notes/contract/notes.ts'
import { rememberSelection } from '@gouda/plugin-notes/client/model.ts'
import { useApp } from '../state/app.tsx'

export function Context() {
  const app = useApp()
  const jump = (worktreeId: string, target: ContextJump) => {
    if (target.tool === 'notes' && target.scope && target.id) rememberSelection(worktreeId, { scope: target.scope as NoteScope, slug: target.id })
    if (target.tool === 'notes') app.setUi({ tool: 'notes', section: null })
  }
  return (
    <Show when={app.worktree()?.id} keyed>
      {(worktreeId) => (
        <ContextView
          api={app.api}
          worktreeId={worktreeId}
          sessions={app.sessionsFor(worktreeId)}
          watch={['notes:changed', 'github:prs', 'github:pr-synced']}
          onJump={(target) => jump(worktreeId, target)}
          onNotify={(message) => app.notify('info', message)}
        />
      )}
    </Show>
  )
}
