import { Show } from 'solid-js'
import { EmptyState } from '@gouda/ui/kit.tsx'
import { IssuesSection } from '@gouda/plugin-sources/client/IssuesSection.tsx'
import { linearView } from '@gouda/plugin-linear/client/view.tsx'
import { useApp } from '../state/app.tsx'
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
          onSelect={(key) => app.setUi('issueByProject', project.id, key)}
          onReconnect={() => app.setUi('settingsOpen', true)}
          onMapSources={() => app.setUi('projectSettingsId', project.id)}
          onOpen={(url) => void openExternal(url).catch(app.fail)}
        />
      )}
    </Show>
  )
}
