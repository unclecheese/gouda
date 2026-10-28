import { createSignal, onCleanup } from 'solid-js'
import type { PullView } from '../../contract.ts'
import type { GitHubApi } from '../api.ts'

const KEY = 'gouda.github.views'

const remembered = (): Record<string, string> => {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(KEY) ?? '{}') as Record<string, string>
  } catch {
    return {}
  }
}

/** A view as the dialog sends it: a new one has no id until it's saved. */
export type ViewDraft = Omit<PullView, 'id'> & { id?: string }

/**
 * The PR list's saved views, as the service keeps them for every project, and the one picked in each project, which
 * is remembered. Until they've loaded `query` is null; a view no longer saved falls back to every pull request.
 */
export function createPullViews(api: GitHubApi, projectId: () => string) {
  const [views, setViews] = createSignal<PullView[] | null>(null)
  api.get<PullView[]>('/v1/github/views').then(setViews, () => setViews([]))
  onCleanup(api.on('github:views', (next: PullView[]) => setViews(next)))

  const [picked, setPicked] = createSignal(remembered())
  const current = () => views()?.find((view) => view.id === picked()[projectId()]) ?? null
  const pick = (id: string) => {
    const next = { ...picked(), [projectId()]: id }
    setPicked(next)
    globalThis.localStorage?.setItem(KEY, JSON.stringify(next))
  }
  const save = async (next: ViewDraft[]) => {
    const saved = await api.put<PullView[]>('/v1/github/views', next)
    setViews(saved)
    return saved
  }

  return {
    list: () => views() ?? [],
    current,
    query: () => (views() == null ? null : current()?.query ?? ''),
    pick,
    save,
  }
}
