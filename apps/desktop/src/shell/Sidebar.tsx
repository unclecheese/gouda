import { createMemo, For, Show } from 'solid-js'
import { GIT_OPERATION_LABELS, type Project, type SidebarGroup, type Worktree } from '@gouda/protocol/domain.ts'
import { GROUP_ORDER, GROUP_TITLE, groupOf } from '@gouda/core/grouping.ts'
import { EmptyState, IconButton, Button, SegmentedControl, StateDot, StateTag, Icon } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { relativeTime } from '../views/time.ts'
import { Reviews } from './GitHub.tsx'
import { MyIssuesSegment } from './Issues.tsx'

export function Sidebar(props: {
  onNewWorktree(project: Project): void
  onProjectSettings(project: Project): void
  onAddProject(): void
  onWorktreeContextMenu(worktree: Worktree, event: MouseEvent): void
}) {
  const app = useApp()

  const groups = createMemo(() => {
    const buckets = new Map<SidebarGroup, Worktree[]>()
    for (const worktree of app.projectWorktrees()) {
      if (worktree.archivedAt != null) continue
      const group = groupOf(worktree, app.data.prs[worktree.id])
      buckets.set(group, [...(buckets.get(group) ?? []), worktree])
    }
    return GROUP_ORDER.filter((g) => buckets.get(g)?.length).map((g) => ({
      id: g,
      title: GROUP_TITLE[g],
      items: buckets.get(g)!.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.order - b.order),
    }))
  })

  return (
    <aside class="sidebar">
      <Show
        when={app.project()}
        fallback={<EmptyState icon="folder" title="No projects yet" body="Add a git repository to start." action={<Button variant="filled" icon="plus" onClick={() => props.onAddProject()}>add project</Button>} />}
      >
        {(project) => (
          <>
            <div class="sidebar-header">
              <div class="sidebar-title">
                <span class="name">{project().name}</span>
                <span class="path" title={project().repoPath}>{tildify(project().repoPath)}</span>
              </div>
              <IconButton icon="settings" title="Project settings" onClick={() => props.onProjectSettings(project())} />
              <IconButton icon="square-pen" title="New worktree" accent onClick={() => props.onNewWorktree(project())} />
            </div>
            <div class="sidebar-segments">
              <SegmentedControl
                value={app.ui.mode}
                onChange={(mode) => app.setUi('mode', mode)}
                options={[
                  { value: 'mine', label: 'My Work' },
                  { value: 'reviews', label: 'Reviews' },
                  { value: 'issues', label: 'Issues' },
                ]}
              />
            </div>
            <Show when={app.ui.mode === 'mine'} fallback={app.ui.mode === 'issues' ? <MyIssuesSegment /> : <Reviews />}>
              <div class="sidebar-list">
                <For each={groups()}>
                  {(group) => (
                    <div class="group">
                      <div class="group-title"><span>{group.title}</span><span class="rule" /><span>{group.items.length}</span></div>
                      <div class="group-rows">
                        <For each={group.items}>
                          {(worktree) => (
                            <WorktreeRow
                              worktree={worktree}
                              group={group.id}
                              onContextMenu={(e) => props.onWorktreeContextMenu(worktree, e)}
                            />
                          )}
                        </For>
                      </div>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </>
        )}
      </Show>
    </aside>
  )
}

export const tildify = (path: string) => path.replace(/^\/Users\/[^/]+/, '~')

function WorktreeRow(props: { worktree: Worktree; group: SidebarGroup; onContextMenu(e: MouseEvent): void }) {
  const app = useApp()
  const state = () => app.stateOf(props.worktree.id)
  const pr = () => app.data.prs[props.worktree.id]
  const selected = () => app.worktree()?.id === props.worktree.id
  const dim = () => props.group === 'merged'
  const provisioning = () => props.worktree.provisioning
  const meta = () => {
    const p = provisioning()
    if (p?.status === 'running') return 'creating…'
    if (p?.status === 'failed') return p.error ?? 'creation failed'
    const prText = pr() ? `#${pr()!.number}` : props.worktree.isPrimary ? 'project folder' : 'no PR'
    const lastSession = app.sessionsFor(props.worktree.id).map((s) => s.createdAt).sort().at(-1)
    const activity = pr()?.updatedAt ?? lastSession ?? props.worktree.createdAt
    return `${prText} · ${relativeTime(activity)}`
  }

  return (
    <button
      type="button"
      class="wt-row"
      data-selected={selected() ? '' : undefined}
      data-attention={state() === 'needs_input' ? '' : undefined}
      data-dim={dim() ? '' : undefined}
      onClick={() => {
        app.setUi('worktreeByProject', props.worktree.projectId, props.worktree.id)
        app.setUi('section', null)
      }}
      onContextMenu={(e) => { e.preventDefault(); props.onContextMenu(e) }}
    >
      <span class="wt-bar" data-state={state()} data-group={state() === 'idle' ? props.group : undefined}>
        <Show when={state() === 'running'}><span class="throb" /></Show>
      </span>
      <span class="wt-main">
        <span class="wt-name">{props.worktree.name}</span>
        <span class="wt-meta-line">
          <StateTag state={state()} />
          <Show when={props.worktree.origin?.kind === 'workflow'}>
            <span class="g-tag wt-origin" title="Made by a workflow run">workflow</span>
          </Show>
          <Show when={props.worktree.origin?.kind === 'schedule'}>
            <span class="g-tag wt-origin" title="Made by a workflow’s schedule">scheduled</span>
          </Show>
          <Show when={app.data.git[props.worktree.id]?.operation}>
            {(operation) => <span class="g-tag wt-operation" title={`A ${operation()} is in progress`}>{GIT_OPERATION_LABELS[operation()].tag}</span>}
          </Show>
          <span class="wt-meta" data-error={provisioning()?.status === 'failed' ? '' : undefined}>{meta()}</span>
        </span>
      </span>
      <Show when={app.docker(props.worktree.id)?.running}>
        {(running) => (
          <span class="wt-docker" title={`${running()} running container${running() === 1 ? '' : 's'}`}>
            <Icon name="docker" size={12} />
          </span>
        )}
      </Show>
      <span class="wt-indicator">
        <Show when={provisioning()?.status !== 'running'} fallback={<Icon name="loader" size={10} class="g-spinner" />}>
          <StateDot state={state()} />
        </Show>
      </span>
    </button>
  )
}
