import { Show } from 'solid-js'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import { Button } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { openInEditor } from '../state/editor.ts'

export function Changes() {
  const app = useApp()
  return (
    <Show when={app.worktree()}>
      {(worktree) => (
        <ChangesView
          api={app.api}
          worktreeId={worktree().id}
          git={app.data.git[worktree().id]}
          branchActions={
            <Show when={app.canCreatePull(worktree().id)}>
              <Button icon="pr" onClick={() => app.setUi('createPullWorktreeId', worktree().id)}>Create pull request…</Button>
            </Show>
          }
          onError={app.fail}
          onCommitted={() => app.notify('info', 'Committed.')}
          onPushed={() => app.notify('info', 'Pushed.')}
          onPulled={() => app.notify('info', 'Pulled.')}
          onOpenInEditor={(path, line, from) => openInEditor(app, { path, line }, from)}
        />
      )}
    </Show>
  )
}
