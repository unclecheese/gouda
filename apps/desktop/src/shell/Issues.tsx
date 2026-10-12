import { Show } from 'solid-js'
import { EmptyState } from '@gouda/ui/kit.tsx'
import type { SourceItemKey } from '@gouda/plugin-sources/contract.ts'
import { IssuesSection } from '@gouda/plugin-sources/client/IssuesSection.tsx'
import { LinkedIssues } from '@gouda/plugin-sources/client/LinkedIssues.tsx'
import { MyIssues } from '@gouda/plugin-sources/client/MyIssues.tsx'
import { linearView } from '@gouda/plugin-linear/client/view.tsx'
import { rollbarView } from '@gouda/plugin-rollbar/client/view.tsx'
import { useApp, type App } from '../state/app.tsx'
import { openExternal } from '../state/dialogs.ts'
import { startWhenReady } from '../state/sessions.ts'
import { openWorktree } from './Workflows.tsx'

const VIEWS = [linearView, rollbarView]

/** Where the issue views send the user to replace a source's key, or to map the project's sources. */
const settingsLinks = (app: App, projectId: string) => ({
  onReconnect: () => app.setUi('settingsOpen', true),
  onMapSources: () => app.setUi('projectSettingsId', projectId),
})

/** Opens a URL in the user's browser. */
const opener = (app: App) => (url: string) => void openExternal(url).catch(app.fail)

/** The Issues section, on the selected project. */
export function Issues() {
  const app = useApp()
  return (
    <Show when={app.project()} keyed fallback={<EmptyState icon="circle-dot" title="No project selected" body="Pick a project to see its issues." />}>
      {(project) => (
        <IssuesSection
          api={app.api}
          projectId={project.id}
          views={VIEWS}
          selected={app.ui.issueByProject[project.id] ?? null}
          onSelect={(item) => app.setUi('issueByProject', project.id, item)}
          {...settingsLinks(app, project.id)}
          onOpen={opener(app)}
          worktree={linkable(app)}
          onStarted={(worktree, prompt) => {
            app.setUi('worktreeByProject', project.id, worktree.id)
            app.setUi('section', null)
            if (prompt) startWhenReady(app, worktree.id, prompt)
          }}
          onGoToWorktree={(id) => openWorktree(app, id)}
          onFail={app.fail}
        />
      )}
    </Show>
  )
}

/** The worktree on screen, which an issue can be linked to unless it's archived. */
function linkable(app: App): { id: string; name: string } | null {
  const worktree = app.worktree()
  return worktree && worktree.archivedAt == null ? { id: worktree.id, name: worktree.name } : null
}

/** Selects `item` in the Issues section and opens it there. */
function openIssue(app: App, projectId: string, item: SourceItemKey): void {
  app.setUi('issueByProject', projectId, item)
  app.setUi('section', 'issues')
}

/**
 * A pull request's Linked issues: those its worktree links, when it has one, and those its description links to.
 * Picking one opens it in the Issues section.
 */
export function PullLinkedIssues(props: { projectId: string; worktreeId: string | null; body: string | null }) {
  const app = useApp()
  return (
    <LinkedIssues
      api={app.api}
      views={VIEWS}
      worktreeId={props.worktreeId}
      text={props.body}
      onSelect={(item) => openIssue(app, props.projectId, item)}
      onOpen={opener(app)}
      onConnect={settingsLinks(app, props.projectId).onReconnect}
    />
  )
}

/** The sidebar's Issues segment. Picking an issue opens it in the Issues section. */
export function MyIssuesSegment() {
  const app = useApp()
  return (
    <Show when={app.project()} keyed>
      {(project) => (
        <MyIssues
          api={app.api}
          projectId={project.id}
          view={linearView}
          selected={app.ui.section === 'issues' ? app.ui.issueByProject[project.id] ?? null : null}
          onSelect={(item) => openIssue(app, project.id, item)}
          {...settingsLinks(app, project.id)}
        />
      )}
    </Show>
  )
}
