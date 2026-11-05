import { Show } from 'solid-js'
import { isLive } from '@gouda/protocol/domain.ts'
import type { PullRequestViewProps } from '@gouda/plugin-github/client/pr/PullRequestView.tsx'
import type { ResolveInWorktreeHandler } from '@gouda/plugin-github/client/pr/ResolveInWorktree.tsx'
import { EmptyState } from '@gouda/ui/kit.tsx'
import { CheckoutAction } from '@gouda/plugin-github/client/list/CheckoutAction.tsx'
import { GitHubSection } from '@gouda/plugin-github/client/list/GitHubSection.tsx'
import { useApp, type App } from '../state/app.tsx'
import { openExternal } from '../state/dialogs.ts'
import { openInEditor } from '../state/editor.ts'
import { goToSession } from '../state/notifications.ts'
import { createTestFilter } from '../state/tests.ts'
import { archiveWorktree, resolveInWorktree } from '../state/worktrees.ts'
import { PullLinkedIssues } from './Issues.tsx'
import { createWorkflowMenu } from './WorkflowMenu.tsx'

/** Takes you to a pull request's worktree, with its Pull request tool in front. */
function goToWorktree(app: App, worktreeId: string): void {
  const worktree = app.data.worktrees.find((w) => w.id === worktreeId)
  if (!worktree) return
  app.setUi('projectId', worktree.projectId)
  app.setUi('worktreeByProject', worktree.projectId, worktree.id)
  app.showTool('pr')
}

/** Archives the live worktree pull request `number` is checked out in, when there is one. */
function archiveFor(app: App, projectId: string, number: number): (() => void) | undefined {
  const worktree = app.data.worktrees.find((w) => w.projectId === projectId && w.archivedAt == null && app.data.prs[w.id]?.number === number)
  return worktree && (() => void archiveWorktree(app, worktree))
}

/** Takes a pull request's base into the live worktree `number` is checked out in, when there is one. */
function resolveFor(app: App, projectId: string, number: number): ResolveInWorktreeHandler | undefined {
  const worktree = app.data.worktrees.find((w) => w.projectId === projectId && isLive(w) && app.data.prs[w.id]?.number === number)
  return worktree && ((way, base, force) => resolveInWorktree(app, worktree, way, base, force))
}

/** The worktree pull request `number` is checked out in, a live one before an archived one. */
function guideFor(app: App, projectId: string, number: number): PullRequestViewProps['guide'] {
  const worktree = app.data.worktrees.find((w) => w.projectId === projectId && w.archivedAt == null && app.data.prs[w.id]?.number === number)
  return worktree && { worktreeId: worktree.id, onOpenSession: (sessionId) => goToSession(app, sessionId) }
}

function worktreeFor(app: App, projectId: string, number: number): string | null {
  const held = app.data.worktrees.filter((w) => w.projectId === projectId && app.data.prs[w.id]?.number === number)
  return (held.find((w) => w.archivedAt == null) ?? held[0])?.id ?? null
}

const githubProject = (app: App) => {
  const project = app.project()
  return project?.githubRepo ? { id: project.id, repo: project.githubRepo } : null
}

/** The GitHub section, on the selected project. */
export function GitHub() {
  const app = useApp()
  const tests = createTestFilter(app, () => app.project())
  const workflows = createWorkflowMenu(app)
  return (
    <Show when={githubProject(app)} keyed fallback={<EmptyState icon="github" title="Not on GitHub" body="This project's origin isn't a GitHub repository." />}>
      {(project) => (
        <>
          <GitHubSection
            api={app.api}
            projectId={project.id}
            repo={project.repo}
            selected={app.ui.pullByProject[project.id] ?? null}
            onSelect={(number) => app.setUi('pullByProject', project.id, number)}
            onGoToWorktree={(id) => goToWorktree(app, id)}
            archiveFor={(number) => archiveFor(app, project.id, number)}
            resolveFor={(number) => resolveFor(app, project.id, number)}
            guideFor={(number) => guideFor(app, project.id, number)}
            linkedIssues={(number, body) => <PullLinkedIssues projectId={project.id} worktreeId={worktreeFor(app, project.id, number)} body={body()} />}
            tests={tests}
            rowActions={(pull) => (
              <CheckoutAction
                api={app.api}
                projectId={project.id}
                pull={pull}
                onCheckedOut={(worktree) => {
                  app.setUi('worktreeByProject', project.id, worktree.id)
                  app.showTool('pr')
                }}
                onFail={(failure) => app.fail(new Error(failure.text))}
              />
            )}
            onReconnect={() => app.setUi('settingsOpen', true)}
            onOpen={(url) => void openExternal(url).catch(app.fail)}
            onOpenInEditor={(path, line, from) => openInEditor(app, { path, line }, from)}
            onRowContextMenu={(pull, event) => void workflows.open({ for: 'pr', projectId: project.id, number: pull.number }, event)}
          />
          {workflows.view()}
        </>
      )}
    </Show>
  )
}
