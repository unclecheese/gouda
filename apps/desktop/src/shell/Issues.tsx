import { Show } from 'solid-js'
import { EmptyState } from '@gouda/ui/kit.tsx'
import type { SourceItemRef } from '@gouda/plugin-sources/contract.ts'
import { IssuesSection } from '@gouda/plugin-sources/client/IssuesSection.tsx'
import { MyIssues } from '@gouda/plugin-sources/client/MyIssues.tsx'
import { linearView } from '@gouda/plugin-linear/client/view.tsx'
import { useApp, type App } from '../state/app.tsx'
import { openExternal } from '../state/dialogs.ts'

/** The Issues section, on the selected project. */
export function Issues() {
  const app = useApp()
  return (
    <Show when={app.project()} keyed fallback={<EmptyState icon="circle-dot" title="No project selected" body="Pick a project to see its issues." />}>
      {(project) => (
        <IssuesSection
          api={app.api}
          projectId={project.id}
          views={[linearView]}
          selected={app.ui.issueByProject[project.id] ?? null}
          onSelect={(item) => app.setUi('issueByProject', project.id, item)}
          onReconnect={() => app.setUi('settingsOpen', true)}
          onMapSources={() => app.setUi('projectSettingsId', project.id)}
          onOpen={(url) => void openExternal(url).catch(app.fail)}
        />
      )}
    </Show>
  )
}

/** Selects `item` in the Issues section and opens it there. */
function openIssue(app: App, projectId: string, item: SourceItemRef): void {
  app.setUi('issueByProject', projectId, item)
  app.setUi('section', 'issues')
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
          onReconnect={() => app.setUi('settingsOpen', true)}
          onMapSources={() => app.setUi('projectSettingsId', project.id)}
        />
      )}
    </Show>
  )
}
