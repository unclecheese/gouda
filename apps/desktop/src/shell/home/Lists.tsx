import { createSignal, For, type JSX } from 'solid-js'
import { useApp } from '../../state/app.tsx'
import { reviewPull, startItem, type HomeModel } from '../../state/home.ts'
import { goToWorktree } from '../../state/notifications.ts'
import { relativeTime } from '../../views/time.ts'

const SHOWN = 5

function List<T>(props: { title: string; items: T[]; empty: string; children: (item: T) => JSX.Element }) {
  return (
    <section class="home-list" aria-label={props.title}>
      <div class="home-list-title">{props.title}<span class="home-count">{props.items.length}</span></div>
      <div class="home-list-rows">
        <For each={props.items.slice(0, SHOWN)} fallback={<p class="home-list-empty">{props.empty}</p>}>{props.children}</For>
      </div>
    </section>
  )
}

/** Where the next piece of work comes from: what's assigned to you, reviews asked of you, and the worktrees you were last in. */
export function Lists(props: { model: HomeModel }) {
  const app = useApp()
  const [busy, setBusy] = createSignal<string | null>(null)
  const once = (key: string, run: () => Promise<boolean>, done: () => void) => {
    if (busy()) return
    setBusy(key)
    void run().then((ok) => ok && done()).finally(() => setBusy(null))
  }
  return (
    <div class="home-lists">
      <List title="Assigned to you" items={props.model.assigned()} empty="Nothing assigned to you.">
        {({ project, item }) => (
          <div class="home-row">
            <span class="home-bar" style={{ background: project.colour }} />
            <span class="home-row-text">
              <span class="home-row-title" title={item.title}>{item.title}</span>
              <span class="home-row-meta">{project.name} · {item.identifier}</span>
            </span>
            <button type="button" class="home-action" disabled={busy() != null} onClick={() => once(item.identifier, () => startItem(app, project, item), () => props.model.started(item))}>
              start
            </button>
          </div>
        )}
      </List>
      <List title="Review requests" items={props.model.reviewRequests()} empty="No reviews asked of you.">
        {({ project, pull }) => (
          <div class="home-row">
            <span class="home-bar" style={{ background: project.colour }} />
            <span class="home-row-text">
              <span class="home-row-title" title={pull.title}>{pull.title}</span>
              <span class="home-row-meta">{project.name} · #{pull.number} · {pull.author ?? 'ghost'}</span>
            </span>
            <button type="button" class="home-action" disabled={busy() != null} onClick={() => once(`${project.id}#${pull.number}`, () => reviewPull(app, project, pull.number), () => props.model.reviewed(project.id, pull.number))}>
              review
            </button>
          </div>
        )}
      </List>
      <List title="Recent worktrees" items={props.model.worktrees().slice(0, SHOWN)} empty="No worktrees yet.">
        {(worktree) => {
          const project = () => app.data.projects.find((p) => p.id === worktree.projectId)
          return (
            <button type="button" class="home-row" onClick={() => goToWorktree(app, worktree.id)}>
              <span class="home-bar" style={{ background: project()?.colour }} />
              <span class="home-row-text">
                <span class="home-row-title">{worktree.name}</span>
                <span class="home-row-meta">
                  {project()?.name} · {app.data.prs[worktree.id] ? `#${app.data.prs[worktree.id]!.number}` : 'no PR'} · {relativeTime(props.model.activeAt(worktree), props.model.now())}
                </span>
              </span>
              <span class="home-row-dot" data-state={props.model.worktreeState(worktree.id)} />
            </button>
          )
        }}
      </List>
    </div>
  )
}
