import { createSignal, For, Show } from 'solid-js'
import type { Project } from '@gouda/protocol/domain.ts'
import { Icon, Menu, MenuItem, MenuSeparator } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { projectKey } from '../state/shortcuts.ts'
import { unreadProject } from '../state/unread.ts'
import { ProjectBadge } from './ProjectBadge.tsx'

export function ProjectsRail(props: { onAdd(): void; onReorder(ids: string[]): void; onContextMenu(project: Project, event: MouseEvent): void }) {
  const app = useApp()
  const [dragging, setDragging] = createSignal<string | null>(null)
  const [over, setOver] = createSignal<string | null>(null)

  const drop = (targetId: string) => {
    const from = dragging()
    setDragging(null)
    setOver(null)
    if (!from || from === targetId) return
    const ids = app.data.projects.map((p) => p.id).filter((id) => id !== from)
    ids.splice(ids.indexOf(targetId), 0, from)
    props.onReorder(ids)
  }

  const current = () => (app.ui.home ? null : app.project()?.id)

  return (
    <nav class="rail" aria-label="Projects">
      <button
        type="button"
        class="home-tile"
        aria-label="Home"
        aria-keyshortcuts="Meta+0"
        title="Home ⌘0"
        data-active={app.ui.home ? '' : undefined}
        onClick={() => app.setUi('home', true)}
      >
        <Icon name="house" size={18} />
      </button>
      <span class="rail-rule" />
      <For each={app.data.projects}>
        {(project, place) => (
          <button
            type="button"
            class="project-tile"
            aria-label={project.name}
            aria-keyshortcuts={projectKey(place()) ? `Meta+${projectKey(place())}` : undefined}
            draggable={true}
            data-active={current() === project.id ? '' : undefined}
            data-dragging={dragging() === project.id ? '' : undefined}
            data-drop-target={over() === project.id && dragging() !== project.id ? '' : undefined}
            onClick={() => app.setUi({ projectId: project.id, section: null, home: false })}
            onContextMenu={(e) => { e.preventDefault(); props.onContextMenu(project, e) }}
            onDragStart={(e) => { e.dataTransfer?.setData('text/plain', project.id); setDragging(project.id) }}
            onDragOver={(e) => { e.preventDefault(); setOver(project.id) }}
            onDragLeave={() => setOver(null)}
            onDrop={(e) => { e.preventDefault(); drop(project.id) }}
            onDragEnd={() => { setDragging(null); setOver(null) }}
          >
            <ProjectBadge project={project} size={32} />
            <Show when={current() !== project.id && app.projectRunning(project.id)}><span class="g-orbit" /></Show>
            <Show
              when={app.projectNeedsInput(project.id)}
              fallback={<Show when={current() !== project.id && unreadProject(app, project.id)}><span class="badge" data-unread title="Unread" /></Show>}
            >
              <span class="badge" title="A session needs input" />
            </Show>
            <span class="project-tip" aria-hidden="true">
              <span class="project-tip-name">{project.name}</span>
              <Show when={projectKey(place())}>{(key) => <><kbd>⌘</kbd><kbd>{key()}</kbd></>}</Show>
            </span>
          </button>
        )}
      </For>
      <button type="button" class="add-tile" title="Add project" onClick={() => props.onAdd()}>
        <Icon name="plus" size={14} />
      </button>
    </nav>
  )
}

/** The current project, pinned to the top of the sections rail when the projects rail is hidden. */
export function CollapsedProject(props: { onAdd(): void }) {
  const app = useApp()
  const [open, setOpen] = createSignal(false)
  return (
    <div class="collapsed-project" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button type="button" class="project-tile" data-active="" title={app.project()?.name ?? 'Projects'}>
        <Show when={app.project()} fallback={<Icon name="plus" size={14} />}>
          {(p) => (
            <>
              <ProjectBadge project={p()} size={28} />
              <Icon name="chevron-down" size={9} stroke={3} style={{ color: 'var(--muted)' }} />
            </>
          )}
        </Show>
      </button>
      <Show when={open()}>
        <div class="project-menu">
          <Menu>
            <span class="g-label" style={{ padding: '6px 8px 4px' }}>Projects</span>
            <For each={app.data.projects}>
              {(p) => (
                <MenuItem onClick={() => { app.setUi({ projectId: p.id, section: null }); setOpen(false) }}>
                  <ProjectBadge project={p} size={14} plain />
                  <span style={{ flex: 1 }}>{p.name}</span>
                  <Show when={app.projectNeedsInput(p.id)}><span class="warn-dot" /></Show>
                  <Show when={app.project()?.id === p.id}><span class="check">✓</span></Show>
                </MenuItem>
              )}
            </For>
            <MenuSeparator />
            <MenuItem icon="plus" onClick={() => { setOpen(false); props.onAdd() }}>Add project</MenuItem>
          </Menu>
        </div>
      </Show>
    </div>
  )
}
