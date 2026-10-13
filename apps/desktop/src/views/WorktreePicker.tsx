import { createMemo, createSignal, For, Show } from 'solid-js'
import { Icon } from '@gouda/ui/kit.tsx'
import { relativeTime } from './time.ts'

export type FreeBranch = { branch: string; remote: string | null; updatedAt: number }
export type Pick = { kind: 'existing'; path: string; branch: string } | { kind: 'branch'; branch: string; remote: string | null; updatedAt: number }

const LIMIT = 50

const matches = (terms: string[], ...fields: string[]) => {
  const haystack = fields.join(' ').toLowerCase()
  return terms.every((t) => haystack.includes(t))
}

/** One search over the worktrees git has that Gouda doesn't, and the branches with no worktree at all. */
export function WorktreePicker(props: {
  worktrees: Array<{ path: string; branch: string }>
  branches: FreeBranch[]
  picked: Pick | null
  onPick(pick: Pick | null): void
}) {
  const [query, setQuery] = createSignal('')
  const [active, setActive] = createSignal(0)
  let input: HTMLInputElement | undefined

  const all = createMemo<Pick[]>(() => [
    ...props.worktrees.map((w): Pick => ({ kind: 'existing', ...w })),
    ...props.branches.map((b): Pick => ({ kind: 'branch', ...b })),
  ])
  const found = createMemo(() => {
    const terms = query().toLowerCase().split(/\s+/).filter(Boolean)
    return all().filter((p) => matches(terms, p.branch, p.kind === 'existing' ? p.path : p.remote ?? ''))
  })
  const shown = () => found().slice(0, LIMIT)

  const choose = (pick: Pick | undefined) => {
    if (!pick) return
    props.onPick(pick)
    setQuery('')
    setActive(0)
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((i) => Math.min(Math.max(i + step, 0), shown().length - 1))
      document.querySelectorAll('.pick-row')[active()]?.scrollIntoView?.({ block: 'nearest' })
    } else if (event.key === 'Enter') {
      event.preventDefault()
      choose(shown()[active()])
    } else if (event.key === 'Escape' && query()) {
      event.stopPropagation()
      setQuery('')
    }
  }

  const meta = (pick: Pick) =>
    pick.kind === 'existing' ? pick.path : [pick.remote, relativeTime(pick.updatedAt)].filter(Boolean).join(' · ')

  const row = (pick: Pick) => (
    <>
      <Icon name={pick.kind === 'existing' ? 'folder' : 'git-branch'} size={13} />
      <span class="pick-name">{pick.branch}</span>
      <span class="pick-meta" data-path={pick.kind === 'existing' ? '' : undefined}>{meta(pick)}</span>
    </>
  )

  return (
    <Show
      when={props.picked}
      fallback={
        <Show when={all().length} fallback={<span class="g-field-hint">Every branch already has a worktree.</span>}>
          <div class="picker">
            <input
              ref={(el) => {
                input = el
                requestAnimationFrame(() => el.focus())
              }}
              class="g-input"
              placeholder="Search worktrees and branches"
              value={query()}
              onInput={(e) => { setQuery(e.currentTarget.value); setActive(0) }}
              onKeyDown={onKey}
            />
            <div class="pick-list" role="listbox">
              <For each={shown()} fallback={<span class="g-field-hint pick-empty">No worktree or branch matches “{query()}”.</span>}>
                {(pick, i) => (
                  <button
                    type="button"
                    role="option"
                    class="pick-row"
                    aria-selected={i() === active()}
                    onMouseEnter={() => setActive(i())}
                    onClick={() => choose(pick)}
                  >
                    {row(pick)}
                  </button>
                )}
              </For>
              <Show when={found().length > LIMIT}>
                <span class="g-field-hint pick-empty">{found().length - LIMIT} more. Keep typing to narrow it down.</span>
              </Show>
            </div>
          </div>
        </Show>
      }
    >
      {(pick) => (
        <div class="pick-row pick-picked">
          {row(pick())}
          <button type="button" class="pick-clear" aria-label="Choose a different one" onClick={() => { props.onPick(null); queueMicrotask(() => input?.focus()) }}>
            <Icon name="x" size={12} />
          </button>
        </div>
      )}
    </Show>
  )
}
