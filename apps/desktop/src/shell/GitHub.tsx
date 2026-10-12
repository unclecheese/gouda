import { Show } from 'solid-js'
import { isLive } from '@gouda/protocol/domain.ts'
import type { ResolveInWorktreeHandler } from '@gouda/plugin-github/client/pr/ResolveInWorktree.tsx'
import { EmptyState } from '@gouda/ui/kit.tsx'
import { CheckoutAction } from '@gouda/plugin-github/client/list/CheckoutAction.tsx'
import { GitHubSection } from '@gouda/plugin-github/client/list/GitHubSection.tsx'
import { ReviewQueue } from '@gouda/plugin-github/client/list/ReviewQueue.tsx'
import { useApp, type App } from '../state/app.tsx'
import { openExternal } from '../state/dialogs.ts'
import { openInEditor } from '../state/editor.ts'
import { archiveWorktree, resolveInWorktree } from '../state/worktrees.ts'
import { PullLinkedIssues } from './Issues.tsx'

/** Takes you to a pull request's worktree, with its Pull request tool in front. */
function goToWorktree(app: App, worktreeId: string): void {
  const worktree = app.data.worktrees.find((w) => w.id === worktreeId)
  if (!worktree) return
  app.setUi('projectId', worktree.projectId)
  app.setUi('worktreeByProject', worktree.projectId, worktree.id)
  app.setUi({ tool: 'pr', section: null })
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
  return (
    <Show when={githubProject(app)} keyed fallback={<EmptyState icon="github" title="Not on GitHub" body="This project's origin isn't a GitHub repository." />}>
      {(project) => (
        <GitHubSection
          api={app.api}
          projectId={project.id}
          repo={project.repo}
          selected={app.ui.pullByProject[project.id] ?? null}
          onSelect={(number) => app.setUi('pullByProject', project.id, number)}
          onGoToWorktree={(id) => goToWorktree(app, id)}
          archiveFor={(number) => archiveFor(app, project.id, number)}
          resolveFor={(number) => resolveFor(app, project.id, number)}
          linkedIssues={(number, body) => <PullLinkedIssues projectId={project.id} worktreeId={worktreeFor(app, project.id, number)} body={body()} />}
          rowActions={(pull) => (
            <CheckoutAction
              api={app.api}
              projectId={project.id}
              pull={pull}
              onCheckedOut={(worktree) => {
                app.setUi('worktreeByProject', project.id, worktree.id)
                app.setUi({ tool: 'pr', section: null })
              }}
              onFail={(failure) => app.fail(new Error(failure.text))}
            />
          )}
          onReconnect={() => app.setUi('settingsOpen', true)}
          onOpen={(url) => void openExternal(url).catch(app.fail)}
          onOpenInEditor={(path, line, from) => openInEditor(app, { path, line }, from)}
        />
      )}
    </Show>
  )
}

/** The sidebar's Reviews segment. Picking a pull request opens it in the GitHub section. */
export function Reviews() {
  const app = useApp()
  return (
    <Show when={githubProject(app)} keyed fallback={<EmptyState icon="pr" title="Not on GitHub" body="Reviews come from the project's GitHub repository." />}>
      {(project) => (
        <ReviewQueue
          api={app.api}
          projectId={project.id}
          repo={project.repo}
          selected={app.ui.section === 'github' ? app.ui.pullByProject[project.id] ?? null : null}
          onSelect={(number) => {
            app.setUi('pullByProject', project.id, number)
            app.setUi('section', 'github')
          }}
          onGoToWorktree={(id) => goToWorktree(app, id)}
        />
      )}
    </Show>
  )
}
