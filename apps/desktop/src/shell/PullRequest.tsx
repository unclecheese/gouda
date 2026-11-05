import { createResource, createSignal, Show } from 'solid-js'
import { isLive, type Worktree } from '@gouda/protocol/domain.ts'
import type { StackCandidate, StackDone } from '@gouda/plugin-github/contract.ts'
import { Button, EmptyState, Tabs } from '@gouda/ui/kit.tsx'
import { PullRequestView } from '@gouda/plugin-github/client/pr/PullRequestView.tsx'
import { openExternal } from '../state/dialogs.ts'
import { useApp } from '../state/app.tsx'
import { openInEditor } from '../state/editor.ts'
import { goToSession } from '../state/notifications.ts'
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
  const offer = () => {
    const worktree = app.worktree()
    const pr = worktree ? app.data.prs[worktree.id]?.number : null
    return worktree && pr != null && isLive(worktree) && !stackOf(app, worktree) ? { worktree, pr } : null
  }
  return (
    <>
      <Show when={offer()} keyed>
        {(o) => <StackOffer worktree={o.worktree} pr={o.pr} />}
      </Show>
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
            guide={t.own ? { worktreeId: t.worktree.id, onOpenSession: (sessionId) => goToSession(app, sessionId) } : undefined}
          />
        )}
      </Show>
    </>
  )
}

/** For a pull request stacked by hand on others, each one's base the branch of the one below, an offer to make them a gh stack stack. */
function StackOffer(props: { worktree: Worktree; pr: number }) {
  const app = useApp()
  const [chain] = createResource(() => app.api.get<StackCandidate | null>(`/v1/worktrees/${props.worktree.id}/stack/candidate`).catch(() => null))
  const [adding, setAdding] = createSignal(false)
  const add = async () => {
    setAdding(true)
    try {
      const done = await app.api.post<StackDone>(`/v1/worktrees/${props.worktree.id}/stack/adopt`)
      app.notify('info', done.message)
    } catch (error) {
      app.fail(error)
    } finally {
      setAdding(false)
    }
  }
  return (
    <Show when={chain()}>
      {(found) => {
        const below = () => found().members.length - 1
        return (
          <div class="pr-stack-offer">
            <span>
              #{props.pr} builds on {below()} more open pull request{below() === 1 ? '' : 's'}, down to <code>{found().trunk}</code>.
            </span>
            <Button icon="plus" title="gh stack init, so Gouda can push, sync and commit to the stack" disabled={adding()} onClick={() => void add()}>
              {adding() ? 'Adding…' : 'Add as stack'}
            </Button>
          </div>
        )
      }}
    </Show>
  )
}
