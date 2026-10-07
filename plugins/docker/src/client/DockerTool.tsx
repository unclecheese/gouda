import { createEffect, createSignal, For, on, onCleanup, Show } from 'solid-js'
import { Chip, StatusDot } from '@gouda/ui/kit.tsx'
import type { DockerChanged, DockerContainerSummary } from '../contract.ts'
import type { DockerApi } from './api.ts'
import { ContainerDetail } from './ContainerDetail.tsx'
import { containerTone } from './model.ts'
import { rememberSelection, selectedContainer } from './view-state.ts'
import './docker.css'

/** A worktree's Docker tool: one chip per linked container, and the selected one's detail. */
export function DockerTool(props: {
  api: DockerApi
  worktreeId: string
  onNotify(message: string): void
  onOpenShell(command: string, title: string): void
}) {
  const [linked, setLinked] = createSignal<DockerContainerSummary[] | null>(null)
  const [selected, setSelected] = createSignal<string | null>(null)

  let generation = 0
  const load = async () => {
    const mine = ++generation
    const worktreeId = props.worktreeId
    try {
      const list = await props.api.get<DockerContainerSummary[]>(`/v1/worktrees/${worktreeId}/containers`)
      if (mine !== generation) return
      setLinked(list)
      const current = selected() ?? selectedContainer(worktreeId)
      setSelected(list.some((c) => c.id === current) ? current! : (list[0]?.id ?? null))
    } catch {
      if (mine === generation) setLinked([])
    }
  }
  createEffect(on(() => props.worktreeId, () => {
    setLinked(null)
    setSelected(null)
    void load()
  }))
  createEffect(on(selected, (id) => id && rememberSelection(props.worktreeId, id)))
  onCleanup(props.api.on('docker:changed', (payload: DockerChanged) => {
    if (payload.scopes.includes('containers')) void load()
  }))

  return (
    <div class="docker docker-tool">
      <div class="docker-chips docker-tool-chips" role="toolbar" aria-label="Linked containers">
        <For each={linked()}>
          {(c) => (
            <Chip title={c.name} selected={selected() === c.id} leading={<StatusDot tone={containerTone(c.state)} />} onClick={() => setSelected(c.id)}>
              {c.composeService ?? c.name}
            </Chip>
          )}
        </For>
      </div>
      <Show when={selected()} keyed fallback={<p class="docker-empty">{linked() ? 'No containers linked to this worktree.' : 'Loading…'}</p>}>
        {(id) => <ContainerDetail api={props.api} target={id} worktreeId={props.worktreeId} onNotify={props.onNotify} onOpenShell={props.onOpenShell} onRemoved={() => void load()} />}
      </Show>
    </div>
  )
}
