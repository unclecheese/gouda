import { Show } from 'solid-js'
import { GIT_OPERATION_LABELS } from '@gouda/protocol/domain.ts'
import { Icon } from '@gouda/ui/kit.tsx'
import { useService } from '../api/service.tsx'
import { useApp } from '../state/app.tsx'
import type { HomeModel } from '../state/home.ts'

export function Footer(props: { home: HomeModel }) {
  const app = useApp()
  const { status } = useService()
  const git = () => {
    const w = app.worktree()
    return w && w.archivedAt == null && !w.provisioning ? app.data.git[w.id] : undefined
  }
  const statusText = () => {
    const g = git()
    if (!g) return null
    const changes = g.modified + g.untracked
    return changes ? `${changes} uncommitted` : 'clean'
  }
  return (
    <footer class="footer">
      <Show when={app.ui.home}>
        <span>{props.home.running().length} running · {props.home.needInput()} need input · {props.home.inbox().length} in inbox</span>
        <span class="footer-keys">⌘0 home · ⌘1–{Math.min(9, Math.max(1, app.data.projects.length))} projects</span>
      </Show>
      <Show when={!app.ui.home && app.worktree()}>
        {(w) => (
          <>
            <span class="branch"><Icon name="git-branch" size={12} stroke={2.2} />{git()?.branch ?? w().branch}</span>
            <Show when={statusText()}>
              <span class="status">
                <span class="status-dot" style={{ background: git()?.dirty ? 'var(--warn)' : 'var(--good)' }} />
                {statusText()}
              </span>
            </Show>
            <Show when={git()}>
              {(g) => <span title={g().upstream ?? 'No upstream'}>↑{g().ahead} ↓{g().behind}</span>}
            </Show>
            <Show when={git()?.operation}>
              {(operation) => (
                <span class="footer-operation" title={`${git()?.conflicted ?? 0} conflicted`}>
                  <Icon name="alert" size={12} />{GIT_OPERATION_LABELS[operation()].title}
                </span>
              )}
            </Show>
            <Show when={app.docker(w().id)}>
              {(d) => (
                <span class="docker-footer" data-idle={d().running ? undefined : ''}>
                  <Icon name="docker" size={12} />{d().running}/{d().total} container{d().total === 1 ? '' : 's'}
                </span>
              )}
            </Show>
          </>
        )}
      </Show>
      <Show when={status() !== 'ready'}>
        <span class="lost">service {status() === 'lost' ? 'restarting…' : 'connecting…'}</span>
      </Show>
    </footer>
  )
}
