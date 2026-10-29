import { createMemo, createSignal, onCleanup } from 'solid-js'
import type { PullView } from '../../contract.ts'
import type { GitHubApi } from '../api.ts'

const KEY = 'gouda.github.views'

/** What's kept under `key`, by project. */
export const remembered = <T>(key: string): Record<string, T> => {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(key) ?? '{}') as Record<string, T>
  } catch {
    return {}
  }
}

/** A view as the dialog sends it: a new one has no id until it's saved. */
export type ViewDraft = Omit<PullView, 'id'> & { id?: string }

/** The views as last read, by API client. */
const known = new WeakMap<GitHubApi, PullView[]>()

/**
 * The PR list's saved views, as the service keeps them for every project, and the one picked in each project, which
 * is remembered. Until they've first loaded `query` is null; after that they start as last read while they're read
 * again. A view no longer saved falls back to every pull request.
 */
export function createPullViews(api: GitHubApi, projectId: () => string) {
  const [views, setKnown] = createSignal<PullView[] | null>(known.get(api) ?? null)
  const setViews = (next: PullView[]) => {
    known.set(api, next)
    setKnown(next)
  }
  api.get<PullView[]>('/v1/github/views').then(setViews, () => setViews(views() ?? []))
  onCleanup(api.on('github:views', (next: PullView[]) => setViews(next)))

  const [picked, setPicked] = createSignal(remembered<string>(KEY))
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
    query: createMemo(() => (views() == null ? null : current()?.query ?? '')),
    pick,
    save,
  }
}
