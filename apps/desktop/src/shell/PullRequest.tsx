import { Show } from 'solid-js'
import { isLive } from '@gouda/protocol/domain.ts'
import { Button, EmptyState, Tabs } from '@gouda/ui/kit.tsx'
import { PullRequestView } from '@gouda/plugin-github/client/pr/PullRequestView.tsx'
import { openExternal } from '../state/dialogs.ts'
import { useApp } from '../state/app.tsx'
import { openInEditor } from '../state/editor.ts'
import { openMembers, shownPull, stackOf } from '../state/stacks.ts'
import { createTestFilter } from '../state/tests.ts'
import { archiveWorktree, resolveInWorktree } from '../state/worktrees.ts'
import { PullLinkedIssues } from './Issues.tsx'

/**
 * The worktree's pull request, or for a worktree on a stack, the member picked in the tabs above it. Archiving the
 * worktree and taking its base in act on its branch, so they're offered on its own pull request only.
 */
export function PullRequest() {
  const app = useApp()
  const tests = createTestFilter(app, () => app.project())
  const target = () => {
    const worktree = app.worktree()
    const number = worktree ? shownPull(app, worktree) : null
    const repo = app.project()?.githubRepo
    return worktree && number != null && repo ? { worktree, repo, number, own: app.data.prs[worktree.id]?.number === number, key: `${repo}#${number}` } : null
  }
  const members = () => {
    const worktree = app.worktree()
    const stack = worktree ? stackOf(app, worktree) : null
    return stack ? openMembers(stack).flatMap((member) => (member.pr == null ? [] : [{ id: String(member.pr), label: `#${member.pr}`, title: member.branch }])) : []
  }
  return (
    <>
      <Show when={members().length > 1}>
        <Tabs
          label="Pull requests in this stack"
          tabs={members()}
          active={String(target()?.number ?? '')}
          onChange={(id) => app.setUi('stackPullByWorktree', app.worktree()!.id, Number(id))}
        />
      </Show>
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
            onArchive={t.own && t.worktree.archivedAt == null ? () => void archiveWorktree(app, t.worktree) : undefined}
            onResolve={t.own && isLive(t.worktree) ? (way, base, force) => resolveInWorktree(app, t.worktree, way, base, force) : undefined}
            linkedIssues={(body) => <PullLinkedIssues projectId={t.worktree.projectId} worktreeId={t.worktree.id} body={body()} />}
            tests={tests}
          />
        )}
      </Show>
    </>
  )
}
