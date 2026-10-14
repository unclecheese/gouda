import { createEffect, Match, on, Show, Switch } from 'solid-js'
import { Button, EmptyState } from '@gouda/ui/kit.tsx'
import type { PreviewHost } from '@gouda/plugin-preview/contract.ts'
import { PreviewPane } from '@gouda/plugin-preview/client/PreviewPane.tsx'
import { DEV_SERVER_LABELS, devServerStatus } from '@gouda/plugin-terminal/client/dev-server-status.ts'
import { useApp } from '../state/app.tsx'
import { openExternal } from '../state/dialogs.ts'
import { tauriPreviews } from '../state/preview.ts'

export function Preview(props: { host?: PreviewHost }) {
  const app = useApp()
  return (
    <Show when={app.worktree()?.id} keyed>
      {(worktreeId) => <WorktreePreview host={props.host ?? tauriPreviews} worktreeId={worktreeId} />}
    </Show>
  )
}

/** The Preview tool on a worktree, opening its dev server once that's up. */
function WorktreePreview(props: { host: PreviewHost; worktreeId: string }) {
  const app = useApp()
  const { status, state, running, act } = devServerStatus(app.api, () => props.worktreeId, app.fail)
  const configured = () => app.devServer(app.worktree()?.projectId)
  const home = () => (state() === 'ready' ? status()?.url ?? null : null)
  createEffect(on(home, (url) => url && void act('adopt')))

  const placeholder = () => (
    <Switch>
      <Match when={!configured()}>
        <EmptyState icon="globe" title="Nothing to preview" body="Type an address above. A project with a dev server command opens it here." />
      </Match>
      <Match when={status()}>
        <EmptyState
          icon="server"
          title={`Dev server ${DEV_SERVER_LABELS[state()].toLowerCase()}`}
          body={running() ? 'It opens here once it’s up.' : 'Start it to preview it here, or type an address above.'}
          action={<Show when={!running()}><Button variant="filled" icon="play" onClick={() => void act('start')}>start</Button></Show>}
        />
      </Match>
    </Switch>
  )

  return (
    <PreviewPane
      host={props.host}
      worktreeId={props.worktreeId}
      home={home()}
      placeholder={placeholder}
      devtools={import.meta.env.DEV}
      onOpenExternal={(url) => void openExternal(url).catch(app.fail)}
      onError={app.fail}
    />
  )
}
