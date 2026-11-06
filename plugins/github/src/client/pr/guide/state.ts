import { createSignal, onCleanup } from 'solid-js'
import { GUIDE_CHANGED, type GuideChanged, type GuideView, type ProgressMark } from '../../../guide/model.ts'
import type { GitHubApi } from '../../api.ts'
import { actionFailure } from '../model.ts'

/** A worktree's review guide as the Guide tab reads it: read again whenever it changes, the pull request is read again, or the window comes back. */
export function createGuide(api: GitHubApi, worktreeId: string) {
  const path = `/v1/worktrees/${encodeURIComponent(worktreeId)}/guide`
  const [view, setShown] = createSignal<GuideView | null>(null)
  // A written guide never changes, so a read of the same one keeps the guide already drawn rather than drawing it again.
  const setView = (next: GuideView) => {
    const before = view()?.guide
    const after = next.guide
    const same = before?.guide && after?.guide && before.createdAt === after.createdAt
    setShown(same ? { ...next, guide: { ...after, guide: before.guide } } : next)
  }
  const [failure, setFailure] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  // Explains notes fold on Got it, in the guide and the diff alike. That's the reader's view, not progress.
  const [folded, setFolded] = createSignal<ReadonlySet<string>>(new Set())

  // Marks still on their way. Until the last answers, a read could undo one shown already, so reads wait for it.
  let marking = 0
  let marked = 0
  const load = async () => {
    try {
      const read = await api.get<GuideView>(path)
      if (marking) return
      setView(read)
      setFailure(null)
    } catch (error) {
      setFailure(actionFailure(error).text)
    }
  }
  void load()
  const offs = [
    api.on(GUIDE_CHANGED, (payload: GuideChanged) => payload?.worktreeId === worktreeId && void load()),
    api.on('github:pr-synced', () => void load()),
  ]
  const onFocus = () => void load()
  window.addEventListener('focus', onFocus)
  onCleanup(() => {
    offs.forEach((off) => off())
    window.removeEventListener('focus', onFocus)
  })

  const act = async (work: () => Promise<GuideView>) => {
    setBusy(true)
    setFailure(null)
    try {
      setView(await work())
    } catch (error) {
      setFailure(actionFailure(error).text)
    } finally {
      setBusy(false)
    }
  }

  return {
    worktreeId,
    view,
    failure,
    busy,
    generate: (focus?: string) => act(() => api.post<GuideView>(`${path}/generate`, focus ? { focus } : {})),
    stop: () => act(() => api.post<GuideView>(`${path}/stop`)),
    folded: (key: string) => folded().has(key),
    fold: (key: string, fold: boolean) => setFolded((current) => {
      const next = new Set(current)
      if (fold) next.add(key)
      else next.delete(key)
      return next
    }),
    /** Marks at once, then tells the service. */
    mark: (mark: ProgressMark) => {
      const current = view()
      const progress = current?.guide?.progress
      if (!current?.guide || !progress) return
      const [list, key] = 'page' in mark ? (['pages', mark.page] as const) : (['notes', mark.note] as const)
      const rest = progress[list].filter((existing) => existing !== key)
      setView({ ...current, guide: { ...current.guide, progress: { ...progress, [list]: mark.done ? [...rest, key] : rest } } })
      const sent = ++marked
      marking++
      api.post<GuideView>(`${path}/progress`, mark).then(
        (next) => {
          marking--
          if (sent === marked) setView(next)
        },
        (error) => {
          marking--
          setFailure(actionFailure(error).text)
          void load()
        },
      )
    },
  }
}

export type GuideState = ReturnType<typeof createGuide>

/** Names the guide on screen for the page it keeps open: its worktree and when it was written, so a new guide starts afresh. */
export const guidePlace = (guide: GuideState): string | null => {
  const stored = guide.view()?.guide
  return stored ? `${guide.worktreeId}:${stored.createdAt}` : null
}
