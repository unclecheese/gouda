import { onCleanup, Show } from 'solid-js'
import { notesCommands } from '@gouda/plugin-notes/client/commands.ts'
import { NotesView } from '@gouda/plugin-notes/client/NotesView.tsx'
import { useApp, type ShellContext } from '../state/app.tsx'

export function Notes() {
  const app = useApp()
  return (
    <Show when={app.worktree()?.id} keyed>
      {(worktreeId) => <NotesView api={app.api} worktreeId={worktreeId} projectId={app.worktree()!.projectId} onSaved={() => app.notify('info', 'Note saved')} />}
    </Show>
  )
}

export function NotesCommands() {
  const app = useApp()
  onCleanup(app.commands.register(...notesCommands<ShellContext>({ open: (ctx) => ctx.app.setUi({ tool: 'notes', section: null }) })))
  return null
}
