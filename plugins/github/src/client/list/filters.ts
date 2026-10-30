import { createMemo, createSignal } from 'solid-js'
import type { PullListState } from '../../contract.ts'
import { STATES } from './model.ts'
import { remembered } from '@gouda/ui/saved-views.tsx'

const KEY = 'gouda.github.list'

type Filters = { state: PullListState; search: string }

/** The tab and search each project's PR list was left on, remembered, so coming back to it finds them as they were. */
export function createListFilters(projectId: () => string) {
  const [kept, setKept] = createSignal(remembered<Partial<Filters>>(KEY))
  const mine = () => kept()[projectId()] ?? {}
  const keep = (changed: Partial<Filters>) => {
    const next = { ...kept(), [projectId()]: { ...mine(), ...changed } }
    setKept(next)
    globalThis.localStorage?.setItem(KEY, JSON.stringify(next))
  }
  return {
    state: createMemo((): PullListState => STATES.find((state) => state.id === mine().state)?.id ?? 'open'),
    setState: (state: PullListState) => keep({ state }),
    search: createMemo(() => (typeof mine().search === 'string' ? mine().search! : '')),
    setSearch: (search: string) => keep({ search }),
  }
}
