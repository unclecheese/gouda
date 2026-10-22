import { Show } from 'solid-js'
import { isLive } from '@gouda/protocol/domain.ts'
import { Button, EmptyState } from '@gouda/ui/kit.tsx'
import { PullRequestView } from '@gouda/plugin-github/client/pr/PullRequestView.tsx'
import { openExternal } from '../state/dialogs.ts'
import { useApp } from '../state/app.tsx'
import { openInEditor } from '../state/editor.ts'
import { createTestFilter } from '../state/tests.ts'
import { archiveWorktree, resolveInWorktree } from '../state/worktrees.ts'
import { PullLinkedIssues } from './Issues.tsx'

export function PullRequest() {
  const app = useApp()
  const tests = createTestFilter(app, () => app.project())
  const target = () => {
    const worktree = app.worktree()
    const pr = worktree ? app.data.prs[worktree.id] : undefined
    const repo = app.project()?.githubRepo
    return worktree && pr && repo ? { worktree, repo, number: pr.number, key: `${repo}#${pr.number}` } : null
  }
  return (
    <Show
      when={target()}
      keyed
      fallback={
        <EmptyState
          icon="pr"
          title="No pull request for this branch"
          action={
            <Show when={app.worktree() && app.canCreatePull(app.worktree()!.id)}>
              <Button icon="pr" onClick={() => app.setUi('createPullWorktreeId', app.worktree()!.id)}>Create pull request…</Button>
            </Show>
          }
        />
      }
    >
      {(t) => (
        <PullRequestView
          api={app.api}
          repo={t.repo}
          number={t.number}
          onOpen={(url) => void openExternal(url).catch(app.fail)}
          onReconnect={() => app.setUi('settingsOpen', true)}
          onOpenInEditor={(path, line, from) => openInEditor(app, { path, line }, from)}
          onArchive={t.worktree.archivedAt == null ? () => void archiveWorktree(app, t.worktree) : undefined}
          onResolve={isLive(t.worktree) ? (way, base, force) => resolveInWorktree(app, t.worktree, way, base, force) : undefined}
          linkedIssues={(body) => <PullLinkedIssues projectId={t.worktree.projectId} worktreeId={t.worktree.id} body={body()} />}
          tests={tests}
        />
      )}
    </Show>
  )
}
