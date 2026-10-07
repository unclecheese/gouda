import { createMemo, createSignal, For, Match, Show, Switch, type JSX } from 'solid-js'
import { Alert, Button, EmptyState, Icon, IconButton, Label, StatusDot, Tabs } from '@gouda/ui/kit.tsx'
import type { DockerContainerSummary } from '../contract.ts'
import type { DockerApi } from './api.ts'
import { containerTone, filterContainers, groupContainers, shortStatus, type Group } from './model.ts'
import { createDockerList } from './store.ts'
import './docker.css'

type Tab = 'containers' | 'images' | 'volumes' | 'networks'
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'containers', label: 'Containers' },
  { id: 'images', label: 'Images' },
  { id: 'volumes', label: 'Volumes' },
  { id: 'networks', label: 'Networks' },
]

/** The Docker section: every container the daemon knows, grouped by compose project. */
export function DockerSection(props: { api: DockerApi }) {
  const docker = createDockerList(props.api)
  const [tab, setTab] = createSignal<Tab>('containers')
  const [filter, setFilter] = createSignal('')
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(new Set())

  const groups = createMemo(() => groupContainers(filterContainers(docker.containers(), filter())))
  const active = () => groups().filter((g) => g.running > 0)
  const stopped = () => groups().filter((g) => g.running === 0)
  const running = () => docker.containers().filter((c) => c.state === 'running').length
  const unavailable = () => {
    const info = docker.info()
    return info && !info.available ? info : null
  }
  const toggle = (project: string) => {
    const next = new Set(collapsed())
    if (!next.delete(project)) next.add(project)
    setCollapsed(next)
  }

  const row = (c: DockerContainerSummary, inGroup: boolean) => (
    <Row depth={inGroup ? 1 : 0} title={`${c.name} · ${c.status}`} leading={<StatusDot tone={containerTone(c.state)} />} meta={shortStatus(c.status)}>
      {inGroup ? (c.composeService ?? c.name) : c.name}
    </Row>
  )

  const group = (g: Group) => (
    <Show when={g.project} fallback={row(g.containers[0]!, false)}>
      {(project) => (
        <>
          <Row
            depth={0}
            title={project()}
            onClick={() => toggle(project())}
            leading={<Icon name={collapsed().has(project()) ? 'chevron-right' : 'chevron-down'} size={12} class="docker-twist" />}
            meta={`${g.running}/${g.containers.length} running`}
          >
            {project()}
          </Row>
          <Show when={!collapsed().has(project())}>
            <For each={g.containers}>{(c) => row(c, true)}</For>
          </Show>
        </>
      )}
    </Show>
  )

  return (
    <div class="docker">
      <div class="main-header">
        <span class="main-title">Docker</span>
        <Show when={docker.info()?.available}><span class="docker-count">{running()} running</span></Show>
        <div class="main-header-right">
          <IconButton icon="refresh" title="Refresh" disabled={docker.loading()} onClick={() => void docker.refresh()} />
        </div>
      </div>
      <Show when={docker.error()}>{(error) => <div class="docker-alert"><Alert>{error()}</Alert></div>}</Show>
      <Show
        when={!unavailable()}
        fallback={
          <EmptyState
            icon="docker"
            title="Docker isn't available"
            body={unavailable()?.reason === 'not_installed'
              ? "Gouda can't find the docker command. Install Docker or OrbStack, then try again."
              : "Docker isn't running. Start Docker or OrbStack, then try again."}
            action={<Button onClick={() => void docker.refresh()}>Try again</Button>}
          />
        }
      >
        <div class="docker-body">
          <div class="docker-list">
            <Tabs tabs={TABS} active={tab()} onChange={setTab} label="Docker objects" />
            <Switch>
              <Match when={tab() === 'containers'}>
                <div class="docker-toolbar">
                  <input class="g-input docker-filter" placeholder="Filter name / image / project" aria-label="Filter containers" value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} />
                </div>
                <div class="docker-rows">
                  <Show when={docker.containers().length} fallback={<p class="docker-empty">{docker.loading() ? 'Loading…' : 'No containers.'}</p>}>
                    <For each={active()}>{group}</For>
                    <Show when={stopped().length}>
                      <div class="docker-heading"><Label>Stopped</Label><span class="docker-heading-count">{stopped().length}</span></div>
                      <For each={stopped()}>{group}</For>
                    </Show>
                  </Show>
                </div>
              </Match>
            </Switch>
          </div>
        </div>
      </Show>
    </div>
  )
}

export function Row(props: {
  depth: number
  title?: string
  leading?: JSX.Element
  meta?: JSX.Element
  actions?: JSX.Element
  selected?: boolean
  onClick?(): void
  children: JSX.Element
}) {
  return (
    <div
      class="docker-row"
      data-depth={props.depth}
      data-selected={props.selected ? '' : undefined}
      role={props.onClick ? 'button' : undefined}
      tabIndex={props.onClick ? 0 : undefined}
      title={props.title}
      onClick={() => props.onClick?.()}
      onKeyDown={(e) => {
        if (props.onClick && (e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
          e.preventDefault()
          props.onClick()
        }
      }}
    >
      {props.leading}
      <span class="docker-row-name">{props.children}</span>
      <span class="docker-row-meta">{props.meta}</span>
      <Show when={props.actions}><span class="docker-row-actions" onClick={(e) => e.stopPropagation()}>{props.actions}</span></Show>
    </div>
  )
}
