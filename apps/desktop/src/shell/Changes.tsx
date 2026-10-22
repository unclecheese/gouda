import { Show } from 'solid-js'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import type { StashEvent } from '@gouda/plugin-changes/client/StashesView.tsx'
import { saveDocuments } from '@gouda/plugin-editor/client/session.ts'
import { Button } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { openExternal } from '../state/dialogs.ts'
import { openInEditor } from '../state/editor.ts'
import { createTestFilter } from '../state/tests.ts'

const STASHED: Record<StashEvent, string> = { stashed: 'Stashed.', applied: 'Applied the stash.', popped: 'Popped the stash.', dropped: 'Dropped the stash.' }

export function Changes() {
  const app = useApp()
  const tests = createTestFilter(app, () => app.project())
  return (
    <Show when={app.worktree()}>
      {(worktree) => (
        <Show when={app.data.projects.find((p) => p.id === worktree().projectId)}>
          {(project) => (
            <ChangesView
              api={app.api}
              worktreeId={worktree().id}
              projectId={project().id}
              git={app.data.git[worktree().id]}
              defaultBranch={project().defaultBranch}
              baseRemote={project().baseRemote}
              branchActions={
                <Show when={app.canCreatePull(worktree().id)}>
                  <Button icon="pr" onClick={() => app.setUi('createPullWorktreeId', worktree().id)}>Create pull request…</Button>
                </Show>
              }
              onError={app.fail}
              onCommitted={() => app.notify('info', 'Committed.')}
              onPushed={() => app.notify('info', 'Pushed.')}
              onPulled={() => app.notify('info', 'Pulled.')}
              onRebased={() => app.notify('info', 'Rebased.')}
              onMerged={() => app.notify('info', 'Merged.')}
              onStash={(event) => app.notify('info', STASHED[event])}
              origin={worktree().origin}
              beforeSwitch={() => saveDocuments(app.api, worktree().id)}
              onSwitched={(branch, stashed) => app.notify('info', stashed ? `Stashed your changes and switched to ${branch}.` : `Switched to ${branch}.`)}
              onGoToWorktree={(id) => app.setUi('worktreeByProject', project().id, id)}
              pickBranch={app.ui.branchPickerWorktreeId === worktree().id}
              onPickBranchOpened={() => app.setUi('branchPickerWorktreeId', null)}
              onOpenInEditor={(path, line, from) => openInEditor(app, { path, line }, from)}
              githubRepo={project().githubRepo}
              onOpenUrl={(url) => void openExternal(url).catch(app.fail)}
              tests={tests}
            />
          )}
        </Show>
      )}
    </Show>
  )
}
