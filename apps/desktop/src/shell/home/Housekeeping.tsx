import { createMemo, createSignal, Index, Show } from 'solid-js'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { isActive, type DockerContainerSummary } from '@gouda/plugin-docker/contract.ts'
import { useApp } from '../../state/app.tsx'
import { IDLE_AFTER_MS, openOn, type HomeModel } from '../../state/home.ts'
import { archiveWorktree } from '../../state/worktrees.ts'

/** How long a worktree goes with nothing happening in it before what it has running counts as left running. */
const QUIET_MS = 3_600_000

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

type Chore = { key: string; title: string; detail: string; action: string; run(): Promise<unknown> | void }

/** What's been left lying around: merged worktrees still out, changes left uncommitted, and servers left running. */
export function Housekeeping(props: { model: HomeModel }) {
  const app = useApp()
  const [busy, setBusy] = createSignal<string | null>(null)
  const live = () => app.data.worktrees.filter((w) => w.archivedAt == null && !w.provisioning)
  const activeAt = (worktree: Worktree) => props.model.activeAt(worktree)
  const working = (worktreeId: string) => ['running', 'needs_input'].includes(app.stateOf(worktreeId))
  const quietFor = (worktree: Worktree, ms: number) => !working(worktree.id) && props.model.now() - activeAt(worktree) > ms

  const stopIdle = async (servers: Worktree[], containers: Worktree[]) => {
    await Promise.all([
      ...servers.map((w) => app.api.post(`/v1/worktrees/${w.id}/dev-server/stop`)),
      ...containers.map(async (w) => {
        const list = await app.api.get<DockerContainerSummary[]>(`/v1/worktrees/${w.id}/containers`)
        await Promise.all(list.filter(isActive).map((c) => app.api.post(`/v1/docker/containers/${encodeURIComponent(c.id)}/action`, { action: 'stop' })))
      }),
    ])
  }

  const chores = createMemo((): Chore[] => {
    const list: Chore[] = []
    const merged = live().filter((w) => !w.isPrimary && app.data.prs[w.id]?.state === 'merged')
    if (merged.length) {
      list.push({
        key: 'merged',
        title: `${plural(merged.length, 'merged worktree')} not archived`,
        detail: merged.map((w) => w.name).join(', '),
        action: 'archive',
        run: async () => {
          for (const w of merged) await archiveWorktree(app, w)
        },
      })
    }
    const left = live().filter((w) => app.data.git[w.id]?.dirty && quietFor(w, IDLE_AFTER_MS)).sort((a, b) => activeAt(a) - activeAt(b))
    if (left.length) {
      const first = left[0]!
      const files = (app.data.git[first.id]?.modified ?? 0) + (app.data.git[first.id]?.untracked ?? 0)
      list.push({
        key: 'uncommitted',
        title: `${plural(left.length, 'idle worktree')} with uncommitted changes`,
        detail: `${first.name} · ${plural(files, 'file')}${left.length > 1 ? `, and ${left.length - 1} more` : ''}`,
        action: 'open',
        run: () => openOn(app, first, 'changes'),
      })
    }
    const byId = new Map(live().map((w) => [w.id, w]))
    const servers = props.model.devServers().flatMap((s) => (byId.has(s.worktreeId) && quietFor(byId.get(s.worktreeId)!, QUIET_MS) ? [s] : []))
    const containers = live().filter((w) => (app.docker(w.id)?.running ?? 0) > 0 && quietFor(w, QUIET_MS))
    const running = containers.reduce((n, w) => n + app.docker(w.id)!.running, 0)
    if (servers.length || running) {
      const ports = servers.flatMap((s) => (s.port ? [`:${s.port}`] : []))
      const names = [...new Set([...servers.map((s) => byId.get(s.worktreeId)!.name), ...containers.map((w) => w.name)])]
      list.push({
        key: 'running',
        title: [servers.length && plural(servers.length, 'dev server'), running && plural(running, 'container')].filter(Boolean).join(' · ') + ' left running',
        detail: [ports.join(' '), names.join(', ')].filter(Boolean).join(' · '),
        action: 'stop idle',
        run: () => stopIdle(servers.map((s) => byId.get(s.worktreeId)!), containers),
      })
    }
    return list
  })

  const run = (chore: Chore) => {
    setBusy(chore.key)
    void Promise.resolve(chore.run()).catch(app.fail).finally(() => setBusy(null))
  }
  return (
    <section class="home-card home-panel" aria-label="Housekeeping">
      <div class="home-panel-title"><span>Housekeeping</span></div>
      <Show when={chores().length} fallback={<p class="home-panel-empty">Nothing to tidy.</p>}>
        <div class="hk-rows">
          <Index each={chores()}>
            {(chore) => (
              <div class="hk-row">
                <span class="hk-text">
                  <span>{chore().title}</span>
                  <span title={chore().detail}>{chore().detail}</span>
                </span>
                <button type="button" class="home-action" disabled={busy() === chore().key} onClick={() => run(chore())}>{chore().action}</button>
              </div>
            )}
          </Index>
        </div>
      </Show>
    </section>
  )
}
