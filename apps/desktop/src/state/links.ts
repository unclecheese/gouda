import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { onCleanup } from 'solid-js'
import type { OpenedPull } from '@gouda/plugin-github/contract.ts'
import { ApiError } from '@gouda/ui/errors.ts'
import { useApp, type App } from './app.tsx'
import { confirmAction } from './dialogs.ts'
import { openNewWorktree } from './worktrees.ts'

/** A pull request, as a `gouda://pull/<owner>/<repo>/<number>` link names it. */
export type PullLink = { repo: string; number: number }

const PULL = /^gouda:\/\/pull\/([\w.-]+)\/([\w.-]+)\/(\d+)\/?(?:[?#].*)?$/i
const SLOW_MS = 600

export function pullLinkOf(url: string): PullLink | null {
  const match = PULL.exec(url)
  return match ? { repo: `${match[1]}/${match[2]}`, number: Number(match[3]) } : null
}

/**
 * Shows the pull request's worktree, in Reviews when it's someone else's, checking one out when none has it. Any page
 * can open a link, so one from a fork, whose checkout brings in code from outside the repo, is asked about first.
 */
export async function openPullLink(app: App, link: PullLink): Promise<void> {
  const asked = { ...link, projectId: app.ui.projectId }
  const slow = setTimeout(() => app.notify('info', `Opening ${link.repo}#${link.number}…`), SLOW_MS)
  try {
    let opened: OpenedPull
    try {
      opened = await app.api.post<OpenedPull>('/v1/github/pulls/open', asked)
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'pull_from_fork') throw error
      clearTimeout(slow)
      const title = typeof error.details.title === 'string' ? `“${error.details.title}”` : `#${link.number}`
      const ok = await confirmAction(`${error.message} Check out ${title} anyway?`, { title: 'A fork’s pull request', okLabel: 'Check out', danger: true })
      if (!ok) return
      opened = await app.api.post<OpenedPull>('/v1/github/pulls/open', { ...asked, fork: true })
    }
    app.setUi('modeByProject', opened.worktree.projectId, opened.review ? 'reviews' : 'mine')
    app.setUi('projectId', opened.worktree.projectId)
    openNewWorktree(app, opened.worktree)
  } catch (error) {
    app.fail(error)
  } finally {
    clearTimeout(slow)
  }
}

/** Opens a `gouda://` link. */
export function openLink(app: App, url: string): void {
  const pull = pullLinkOf(url)
  if (pull) void openPullLink(app, pull)
  else app.notify('error', `Gouda can’t open ${url}.`)
}

/** Opens the `gouda://` links macOS hands the app: any that launched it, then each as it comes. */
export function LinkSync() {
  const app = useApp()
  const take = () => void invoke<string[]>('take_links').then((urls) => urls.forEach((url) => openLink(app, url)), () => {})
  let off: (() => void) | undefined
  let disposed = false
  void listen('links-waiting', take).then((unlisten) => (disposed ? unlisten() : (off = unlisten)))
  take()
  onCleanup(() => {
    disposed = true
    off?.()
  })
  return null
}
