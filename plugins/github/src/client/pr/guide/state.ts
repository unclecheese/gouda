import { createSignal, onCleanup } from 'solid-js'
import { GUIDE_CHANGED, type GuideChanged, type GuideView, type ProgressMark } from '../../../guide/model.ts'
import type { GitHubApi } from '../../api.ts'
import { actionFailure } from '../model.ts'

/** A worktree's review guide as the Guide tab reads it: read again whenever it changes, the pull request is read again, or the window comes back. */
export function createGuide(api: GitHubApi, worktreeId: string) {
  const path = `/v1/worktrees/${encodeURIComponent(worktreeId)}/guide`
  const [view, setView] = createSignal<GuideView | null>(null)
  const [failure, setFailure] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)

  const load = async () => {
    try {
      setView(await api.get<GuideView>(path))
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
    view,
    failure,
    busy,
    generate: (focus?: string) => act(() => api.post<GuideView>(`${path}/generate`, focus ? { focus } : {})),
    stop: () => act(() => api.post<GuideView>(`${path}/stop`)),
    /** Marks at once, then tells the service. */
    mark: (mark: ProgressMark) => {
      const current = view()
      const progress = current?.guide?.progress
      if (!current?.guide || !progress) return
      const [list, key] = 'page' in mark ? (['pages', mark.page] as const) : (['notes', mark.note] as const)
      const rest = progress[list].filter((existing) => existing !== key)
      setView({ ...current, guide: { ...current.guide, progress: { ...progress, [list]: mark.done ? [...rest, key] : rest } } })
      api.post<GuideView>(`${path}/progress`, mark).then(setView, (error) => {
        setFailure(actionFailure(error).text)
        void load()
      })
    },
  }
}

export type GuideState = ReturnType<typeof createGuide>
