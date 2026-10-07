import { createEffect, createSignal, For, on, onCleanup, Show, type JSX } from 'solid-js'
import { ConfirmButton } from '@gouda/ui/kit.tsx'
import { BUILTIN_NETWORKS, type DockerChanged, type DockerImage, type DockerNetwork, type DockerPruneKind, type DockerScope, type DockerVolume } from '../contract.ts'
import { errorText, type DockerApi } from './api.ts'
import { Row } from './Row.tsx'

type Common = { api: DockerApi; skipConfirm: boolean; onError(message: string): void }

/** Loads one object list when its tab opens, and again whenever the service says that scope changed. */
function createObjects<T>(api: DockerApi, scope: DockerScope, onError: (message: string) => void) {
  const [items, setItems] = createSignal<T[] | null>(null)
  const load = async () => {
    try {
      setItems(await api.get<T[]>(`/v1/docker/${scope}`))
    } catch (e) {
      onError(errorText(e))
    }
  }
  void load()
  onCleanup(api.on('docker:changed', (payload: DockerChanged) => {
    if (payload.scopes.includes(scope)) void load()
  }))
  return { items, load }
}

const PRUNE_COMMAND: Record<DockerPruneKind, string> = {
  containers: 'docker container prune',
  images: 'docker image prune',
  volumes: 'docker volume prune',
  networks: 'docker network prune',
  builder: 'docker builder prune',
}

function ObjectList<T>(props: Common & {
  scope: Exclude<DockerScope, 'containers'>
  noun: string
  pruneConfirm: string
  children: (item: T, act: (work: () => Promise<unknown>) => void) => JSX.Element
}) {
  const objects = createObjects<T>(props.api, props.scope, props.onError)
  const [note, setNote] = createSignal('')
  const [unused, setUnused] = createSignal<number | null>(null)
  createEffect(on(objects.items, () => {
    props.api.get<{ count: number }>(`/v1/docker/${props.scope}/unused`).then(({ count }) => setUnused(count), () => setUnused(null))
  }))
  const act = (work: () => Promise<unknown>) => {
    void work().catch((e) => props.onError(errorText(e))).finally(() => objects.load())
  }
  const prune = async () => {
    setNote('Removing…')
    try {
      const { reclaimed } = await props.api.post<{ reclaimed: string }>('/v1/docker/prune', { kind: props.scope })
      setNote(`Freed ${reclaimed}`)
    } catch (e) {
      setNote('')
      props.onError(errorText(e))
    }
    await objects.load()
  }
  return (
    <>
      <div class="docker-toolbar">
        <span>{objects.items()?.length ?? 0} {props.noun}</span>
        <Show when={note()}><span class="docker-note">{note()}</span></Show>
        <span class="spacer" />
        <ConfirmButton
          title={unused() === 0 ? 'Nothing unused to remove' : `Runs ${PRUNE_COMMAND[props.scope]}`}
          disabled={unused() === 0}
          confirmLabel={props.pruneConfirm}
          skipConfirm={props.skipConfirm}
          onConfirm={() => void prune()}
        >
          Remove unused
        </ConfirmButton>
      </div>
      <div class="docker-rows">
        <Show when={objects.items()?.length} fallback={<p class="docker-empty">{objects.items() ? `No ${props.noun}.` : 'Loading…'}</p>}>
          <For each={objects.items()}>{(item) => props.children(item, act)}</For>
        </Show>
      </div>
    </>
  )
}

const trash = (props: { title: string; confirmLabel: string; skipConfirm: boolean; onConfirm(): void }) => (
  <ConfirmButton variant="quiet" icon="trash" title={props.title} confirmLabel={props.confirmLabel} skipConfirm={props.skipConfirm} onConfirm={props.onConfirm} />
)

export function ImagesTab(props: Common) {
  return (
    <ObjectList<DockerImage> {...props} scope="images" noun="images" pruneConfirm="Prune images?">
      {(img, act) => (
        <Row
          depth={0}
          title={`${img.repository}:${img.tag}`}
          meta={`${img.size}${img.containers ? ` · in use (${img.containers})` : ''}`}
          actions={trash({
            title: 'Remove image',
            confirmLabel: 'Remove image?',
            skipConfirm: props.skipConfirm,
            onConfirm: () => act(() => props.api.post(`/v1/docker/images/${encodeURIComponent(img.id)}/remove`, { force: false })),
          })}
        >
          {img.repository}<span class="docker-muted">:{img.tag}</span>
        </Row>
      )}
    </ObjectList>
  )
}

export function VolumesTab(props: Common) {
  return (
    <ObjectList<DockerVolume> {...props} scope="volumes" noun="volumes" pruneConfirm="Remove unused volumes?">
      {(volume, act) => (
        <Row
          depth={0}
          title={volume.mountpoint}
          meta={volume.composeProject ?? volume.driver}
          actions={trash({
            title: 'Remove volume (deletes its data)',
            confirmLabel: 'Remove volume?',
            skipConfirm: props.skipConfirm,
            onConfirm: () => act(() => props.api.post(`/v1/docker/volumes/${encodeURIComponent(volume.name)}/remove`, { force: false })),
          })}
        >
          {volume.anonymous ? `${volume.name.slice(0, 12)}… (anonymous)` : volume.name}
        </Row>
      )}
    </ObjectList>
  )
}

export function NetworksTab(props: Common) {
  return (
    <ObjectList<DockerNetwork> {...props} scope="networks" noun="networks" pruneConfirm="Prune networks?">
      {(network, act) => (
        <Row
          depth={0}
          title={network.id}
          meta={`${network.driver}${network.internal ? ' · internal' : ''}`}
          actions={BUILTIN_NETWORKS.has(network.name) ? undefined : trash({
            title: 'Remove network',
            confirmLabel: 'Remove network?',
            skipConfirm: props.skipConfirm,
            onConfirm: () => act(() => props.api.post(`/v1/docker/networks/${encodeURIComponent(network.id)}/remove`, {})),
          })}
        >
          {network.name}
        </Row>
      )}
    </ObjectList>
  )
}
