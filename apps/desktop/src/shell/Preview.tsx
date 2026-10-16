import { createEffect, createSignal, Match, on, onCleanup, Show, Switch } from 'solid-js'
import { messageOf } from '@gouda/ui/errors.ts'
import { Button, EmptyState } from '@gouda/ui/kit.tsx'
import type { PreviewHome, PreviewHost, PreviewSettingsChanged } from '@gouda/plugin-preview/contract.ts'
import { PreviewPane } from '@gouda/plugin-preview/client/PreviewPane.tsx'
import { DEV_SERVER_LABELS, devServerStatus } from '@gouda/plugin-terminal/client/dev-server-status.ts'
import { useApp } from '../state/app.tsx'
import { openExternal } from '../state/dialogs.ts'
import { tauriPreviews } from '../state/preview.ts'

export function Preview(props: { host?: PreviewHost }) {
  const app = useApp()
  return (
    <Show when={app.worktree()?.id} keyed>
      {(worktreeId) => <WorktreePreview host={props.host ?? tauriPreviews} worktreeId={worktreeId} projectId={app.worktree()!.projectId} />}
    </Show>
  )
}

/** The Preview tool on a worktree, opening where its project's Preview settings say: by default its dev server, once that's up. */
function WorktreePreview(props: { host: PreviewHost; worktreeId: string; projectId: string }) {
  const app = useApp()
  const [found, setFound] = createSignal<PreviewHome | null>(null)
  const [failed, setFailed] = createSignal<string | null>(null)
  const [finding, setFinding] = createSignal(false)
  let asked = 0
  const find = () => {
    const ask = ++asked
    setFinding(true)
    app.api.get<PreviewHome>(`/v1/worktrees/${props.worktreeId}/preview/home`).then(
      (next) => {
        if (ask !== asked) return
        setFound(next)
        setFailed(null)
      },
      (error) => ask === asked && setFailed(messageOf(error)),
    ).finally(() => ask === asked && setFinding(false))
  }
  find()
  onCleanup(app.api.on('preview:settings-changed', (changed: PreviewSettingsChanged) => changed.projectId === props.projectId && find()))

  const { status, state, running, act } = devServerStatus(app.api, () => props.worktreeId, app.fail)
  const configured = () => app.devServer(props.projectId)
  const devHome = () => (found()?.source === 'dev-server' && state() === 'ready' ? status()?.url ?? null : null)
  const home = () => (found()?.source === 'dev-server' ? devHome() : found()?.url ?? null)
  const error = () => failed() ?? found()?.error ?? null
  createEffect(on(devHome, (url) => url && void act('adopt')))

  const settings = () => <Button variant="quiet" onClick={() => app.setUi('projectSettingsId', props.projectId)}>project settings</Button>
  const placeholder = () => (
    <Switch fallback={<EmptyState icon="globe" title="Nothing to preview" body="Type an address above, or say where this project’s previews open." action={settings()} />}>
      <Match when={error()}>
        {(message) => (
          <EmptyState
            icon="alert"
            title="No address to preview"
            body={message()}
            action={<div class="preview-actions"><Button icon="refresh" disabled={finding()} onClick={find}>try again</Button>{settings()}</div>}
          />
        )}
      </Match>
      <Match when={!found() || (found()!.source === 'command' && finding())}>
        <EmptyState icon="loader" title="Finding the address to preview…" />
      </Match>
      <Match when={found()!.source === 'dev-server' && configured() && status()}>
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
