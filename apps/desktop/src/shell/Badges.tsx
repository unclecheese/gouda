import { Show } from 'solid-js'
import { BadgePills } from '@gouda/plugin-badges/client/BadgePills.tsx'
import { useApp } from '../state/app.tsx'
import { openExternal } from '../state/dialogs.ts'

/** The project's badges in the open worktree's title bar, checked afresh when another worktree opens. */
export function TitleBarBadges() {
  const app = useApp()
  return (
    <Show when={app.worktree()?.id} keyed>
      {(worktreeId) => (
        <BadgePills
          api={app.api}
          projectId={app.worktree()!.projectId}
          worktreeId={worktreeId}
          hasPullRequest={!!app.data.prs[worktreeId]}
          onOpen={(url) => void openExternal(url).catch(app.fail)}
          onError={app.fail}
          onSettings={() => app.setUi({ projectSettingsId: app.worktree()!.projectId, projectSettingsPage: 'title-bar' })}
        />
      )}
    </Show>
  )
}
