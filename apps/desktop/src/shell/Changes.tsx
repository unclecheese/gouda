import { createMemo, createSignal, Show } from 'solid-js'
import type { Worktree } from '@gouda/protocol/domain.ts'
import type { StackCommitRequest, StackDone } from '@gouda/plugin-github/contract.ts'
import { ChangesView } from '@gouda/plugin-changes/client/ChangesView.tsx'
import type { CommitRequest, CommitTarget } from '@gouda/plugin-changes/client/CommitBox.tsx'
import type { StashEvent } from '@gouda/plugin-changes/client/StashesView.tsx'
import { saveDocuments } from '@gouda/plugin-editor/client/session.ts'
import { Button } from '@gouda/ui/kit.tsx'
import { useApp, type App } from '../state/app.tsx'
import { openExternal } from '../state/dialogs.ts'
import { openInEditor } from '../state/editor.ts'
import { openMembers, stackOf } from '../state/stacks.ts'
import { createTestFilter } from '../state/tests.ts'

const STASHED: Record<StashEvent, string> = { stashed: 'Stashed.', applied: 'Applied the stash.', popped: 'Popped the stash.', dropped: 'Dropped the stash.' }

/** What a stack action did, with what it couldn't put back as it found it. */
const said = (done: StackDone) => [done.message, done.warning].filter(Boolean).join(' ')

/** The worktree's own branch and the ones below it on its stack, nearest first, when it has any below it. */
function commitTargets(app: App, worktree: Worktree): CommitTarget[] | null {
  const stack = stackOf(app, worktree)
  if (!stack) return null
  const open = openMembers(stack)
  const at = open.findIndex((member) => member.branch === worktree.branch)
  return at > 0 ? open.slice(0, at + 1).reverse().map(({ branch, pr }) => ({ branch, pr })) : null
}

/** Pushes every branch on the worktree's stack, or syncs the stack with its remote. */
function StackActions(props: { worktreeId: string }) {
  const app = useApp()
  const [running, setRunning] = createSignal<'push' | 'sync' | null>(null)
  const run = async (action: 'push' | 'sync') => {
    setRunning(action)
    try {
      const done = await app.api.post<StackDone>(`/v1/worktrees/${props.worktreeId}/stack/${action}`)
      app.notify(done.warning ? 'error' : 'info', said(done))
    } catch (error) {
      app.fail(error)
    } finally {
      setRunning(null)
    }
  }
  return (
    <>
      <Button icon="arrow-up" title="gh stack push" disabled={running() != null} onClick={() => void run('push')}>{running() === 'push' ? 'Pushing stack…' : 'Push stack'}</Button>
      <Button icon="refresh" title="gh stack sync: rebase the stack onto its trunk, and push it" disabled={running() != null} onClick={() => void run('sync')}>{running() === 'sync' ? 'Syncing stack…' : 'Sync stack'}</Button>
    </>
  )
}

export function Changes() {
  const app = useApp()
  const tests = createTestFilter(app, () => app.project())
  const targets = createMemo(() => {
    const worktree = app.worktree()
    return worktree ? commitTargets(app, worktree) : null
  }, null, { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) })
  const commitTo = async (worktreeId: string, to: CommitTarget, request: CommitRequest) => {
    const body: StackCommitRequest = { member: to.branch, message: request.message, all: request.all }
    const done = await app.api.post<StackDone>(`/v1/worktrees/${worktreeId}/stack/commit`, body)
    app.notify(done.warning ? 'error' : 'info', said(done))
  }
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
                <>
                  <Show when={stackOf(app, worktree())}>
                    <StackActions worktreeId={worktree().id} />
                  </Show>
                  <Show when={app.canCreatePull(worktree().id)}>
                    <Button icon="pr" onClick={() => app.setUi('createPullWorktreeId', worktree().id)}>Create pull request…</Button>
                  </Show>
                </>
              }
              stack={targets() ? { targets: targets()!, commit: (to, request) => commitTo(worktree().id, to, request) } : undefined}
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
