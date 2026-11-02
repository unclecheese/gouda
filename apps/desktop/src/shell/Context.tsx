import { createSignal, Show } from 'solid-js'
import { isProjectFolder } from '@gouda/protocol/domain.ts'
import type { ContextJump } from '@gouda/plugin-agents/contract/context.ts'
import { ContextView } from '@gouda/plugin-agents/client/ContextView.tsx'
import { createNotesModel, rememberSelection } from '@gouda/plugin-notes/client/model.ts'
import { NewNoteButton, NoteEditor, NoteList } from '@gouda/plugin-notes/client/notes.tsx'
import type { SettingsPageId } from '../state/ui.ts'
import { useApp } from '../state/app.tsx'

export function Context() {
  const app = useApp()
  const jump = (target: ContextJump) => {
    if (target.tool === 'settings') return app.setUi({ settingsOpen: true, settingsPage: (target.id ?? 'general') as SettingsPageId })
    const worktree = app.data.worktrees.find((w) => w.id === target.worktreeId)
    if (target.tool !== 'context' || !worktree) return
    if (target.id) rememberSelection(worktree.id, { slug: target.id })
    app.setUi('projectId', worktree.projectId)
    app.setUi('worktreeByProject', worktree.projectId, worktree.id)
    app.setUi('modeByProject', worktree.projectId, 'mine')
    app.showTool('context')
  }
  return (
    <Show when={app.worktree()} keyed>
      {(worktree) => {
        const main = app.data.worktrees.find((w) => w.projectId === worktree.projectId && isProjectFolder(w))
        return <WorktreeContext worktreeId={worktree.id} isMain={worktree.isPrimary} mainName={main?.name ?? 'the project folder'} onJump={jump} />
      }}
    </Show>
  )
}

function WorktreeContext(props: { worktreeId: string; isMain: boolean; mainName: string; onJump(target: ContextJump): void }) {
  const app = useApp()
  const [source, setSource] = createSignal<string | null>(null)
  const model = createNotesModel({ api: app.api, worktreeId: props.worktreeId, onSaved: () => app.notify('info', 'Note saved'), onOpen: () => setSource(null) })
  return (
    <ContextView
      api={app.api}
      worktreeId={props.worktreeId}
      sessions={app.sessionsFor(props.worktreeId)}
      watch={['notes:changed', 'settings:changed', 'github:prs', 'github:pr-synced']}
      source={source()}
      onSource={setSource}
      notes={{
        section: 'notes',
        actions: () => <NewNoteButton model={model} />,
        list: () => <NoteList model={model} active={source() === null} onPick={() => setSource(null)} />,
        editor: () => <NoteEditor model={model} />,
      }}
      lede={props.isMain ? 'Notes here go to every workspace in this project, as well as to this one.' : undefined}
      inherited={[
        { section: 'project-notes', from: props.mainName },
        { section: 'global', from: 'Settings', unset: { label: 'Global context', jump: { tool: 'settings', label: 'Write it in Settings', id: 'context' } } },
      ]}
      onJump={props.onJump}
      onNotify={(message) => app.notify('info', message)}
    />
  )
}
