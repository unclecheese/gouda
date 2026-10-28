import { For, Show } from 'solid-js'
import { formatDuration, toolSubject, toolVerb } from '@gouda/plugin-agents/client/model.ts'
import { useApp } from '../../state/app.tsx'
import type { HomeModel } from '../../state/home.ts'
import { goToSession } from '../../state/notifications.ts'

/** A card for each session Claude is working in: where, for how long, what it's doing now, and how far through its plan. */
export function InFlight(props: { model: HomeModel }) {
  const app = useApp()
  const projectOf = (projectId: string) => app.data.projects.find((p) => p.id === projectId)
  return (
    <section class="home-section" aria-label="In flight">
      <div class="home-title">
        <h2>In flight</h2>
        <span class="home-count">{props.model.running().length}</span>
        <span class="home-rule" />
      </div>
      <div class="flight">
        <For each={props.model.running()} fallback={<p class="home-list-empty">Claude isn't working on anything.</p>}>
          {(session) => {
            const worktree = () => app.data.worktrees.find((w) => w.id === session.worktreeId)
            const project = () => projectOf(worktree()?.projectId ?? '')
            const glance = () => props.model.glances().get(session.id)
            return (
            <button type="button" class="home-card flight-card" title={session.title} onClick={() => goToSession(app, session.id)}>
              <span class="flight-head">
                <span class="flight-bar" style={{ background: project()?.colour }} />
                {project()?.name}
                <span class="flight-clock">
                  <span class="home-pulse" />
                  {formatDuration(props.model.now() - props.model.turnAt(session))}
                </span>
              </span>
              <span class="flight-name">{worktree()?.name}</span>
              <span class="flight-tool">
                <span class="dot">●</span>
                <Show when={glance()?.tool} fallback={<span class="verb">thinking…</span>}>
                  {(tool) => (
                    <>
                      <span class="verb">{toolVerb(tool())}</span>
                      <span class="target">{toolSubject(tool(), worktree()?.path)}</span>
                    </>
                  )}
                </Show>
              </span>
              <Show when={glance()?.plan}>
                {(plan) => (
                  <span class="flight-progress">
                    <span class="flight-segs">
                      <For each={Array.from({ length: plan().total }, (_, i) => i < plan().done)}>{(done) => <span data-done={done ? '' : undefined} />}</For>
                    </span>
                    <span class="n">{plan().done}/{plan().total}</span>
                  </span>
                )}
              </Show>
            </button>
            )
          }}
        </For>
      </div>
    </section>
  )
}
