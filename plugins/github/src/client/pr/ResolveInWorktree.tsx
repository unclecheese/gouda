import { createSignal, Show } from 'solid-js'
import { BusyConfirm, createBusyHold } from '@gouda/plugin-changes/client/busy.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import { Button, ContextMenu } from '@gouda/ui/kit.tsx'

export type ResolveWay = 'rebase' | 'merge'

/** Rebases the pull request's worktree on `base` or merges `base` into it, then shows its Changes. `force` goes ahead while something works there. */
export type ResolveInWorktreeHandler = (way: ResolveWay, base: string, force: boolean) => Promise<void>

/** Resolve in worktree, a menu of Rebase on <base> and Merge <base> in, with what held either back. */
export function ResolveInWorktree(props: { base: string; onResolve: ResolveInWorktreeHandler }) {
  const [menu, setMenu] = createSignal<{ x: number; y: number } | null>(null)
  const [running, setRunning] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const busy = createBusyHold()
  const label = (way: ResolveWay) => (way === 'rebase' ? `Rebase on ${props.base}` : `Merge ${props.base} in`)

  const run = async (way: ResolveWay, force = false) => {
    setRunning(true)
    setError(null)
    busy.clear()
    try {
      await props.onResolve(way, props.base, force)
    } catch (e) {
      if (!busy.hold(e, label(way), () => void run(way, true))) setError(messageOf(e))
    } finally {
      setRunning(false)
    }
  }

  const openMenu = (e: MouseEvent) => {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    setMenu({ x: rect.left, y: rect.bottom + 4 })
  }

  return (
    <div class="pr-resolve">
      <Button icon="chevron-down" aria-haspopup="menu" aria-expanded={menu() != null} disabled={running()} onClick={openMenu}>
        {running() ? 'Resolving…' : 'Resolve in worktree'}
      </Button>
      <Show when={menu()}>
        {(at) => (
          <ContextMenu
            x={at().x}
            y={at().y}
            onClose={() => setMenu(null)}
            items={(['rebase', 'merge'] as const).map((way) => ({
              label: label(way),
              icon: way === 'rebase' ? 'git-branch' : 'git-merge',
              onSelect: () => void run(way),
            }))}
          />
        )}
      </Show>
      <BusyConfirm hold={busy} />
      <Show when={error()}>{(text) => <p class="pr-resolve-error">{text()}</p>}</Show>
    </div>
  )
}
