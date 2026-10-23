import { createSignal } from 'solid-js'
import type { ArchivedWorktree, GitStatus, Worktree } from '@gouda/protocol/domain.ts'
import { dockerArchiveConcern, type ArchiveConcern } from '@gouda/plugin-docker/client/archive.ts'
import { forgetWorktree } from '@gouda/plugin-docker/client/view-state.ts'
import type { ResolveWay } from '@gouda/plugin-github/client/pr/ResolveInWorktree.tsx'
import type { ContextMenuItem } from '@gouda/ui/kit.tsx'
import { ApiError } from '../api/client.ts'
import { TOOLS } from '../shell/ToolsRail.tsx'
import type { App } from './app.tsx'
import { confirmAction } from './dialogs.ts'
import { canStartSession } from './sessions.ts'

export type ArchivePrompt = { worktree: Worktree; concern: ArchiveConcern; resolve(choice: { stopContainers: boolean } | null): void }

const [prompt, setPrompt] = createSignal<ArchivePrompt | null>(null)
export const archivePrompt = prompt

const [archiving, setArchiving] = createSignal<ReadonlySet<string>>(new Set())

/** Whether a worktree is being archived: from the click until it's archived or that fails, apart from while a question about it is open. */
export const isArchiving = (worktreeId: string): boolean => archiving().has(worktreeId)

const markArchiving = (worktreeId: string, on: boolean) =>
  setArchiving((ids) => {
    const next = new Set(ids)
    if (on) next.add(worktreeId)
    else next.delete(worktreeId)
    return next
  })

/** Takes an archived worktree out of the list straight away, rather than once the list is read again, and says when its folder stayed. */
const archived = (app: App, worktree: Worktree, done: ArchivedWorktree | null) => {
  app.setData('worktrees', (w) => w.id === worktree.id, 'archivedAt', Date.now())
  forgetWorktree(worktree.id)
  if (done?.folderKept) app.notify('info', `Archived ${worktree.name}. Its folder is still at ${worktree.path}: ${done.folderKept}.`)
}

const ask = (worktree: Worktree, concern: ArchiveConcern) =>
  new Promise<{ stopContainers: boolean } | null>((resolve) => setPrompt({ worktree, concern, resolve })).finally(() => setPrompt(null))

export async function archiveWorktree(app: App, worktree: Worktree): Promise<void> {
  if (isArchiving(worktree.id)) return
  markArchiving(worktree.id, true)
  try {
    const concern = await dockerArchiveConcern(app.api, worktree.id)
    let request = {}
    if (concern) {
      markArchiving(worktree.id, false)
      const choice = await ask(worktree, concern)
      if (!choice) return
      markArchiving(worktree.id, true)
      request = choice
    }
    try {
      archived(app, worktree, await app.api.post<ArchivedWorktree>(`/v1/worktrees/${worktree.id}/archive`, request))
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'worktree_dirty') return app.fail(error)
      markArchiving(worktree.id, false)
      const ok = await confirmAction(`${error.message} Archiving deletes them.`, { title: `Archive ${worktree.name}?`, okLabel: 'Archive anyway', danger: true })
      if (!ok) return
      markArchiving(worktree.id, true)
      await app.api.post<ArchivedWorktree>(`/v1/worktrees/${worktree.id}/archive`, { ...request, force: true }).then((done) => archived(app, worktree, done), app.fail)
    }
  } finally {
    markArchiving(worktree.id, false)
  }
}

/** Rebases `worktree` on `base` or merges `base` into it, then shows its Changes, where a conflict that stopped it waits. */
export async function resolveInWorktree(app: App, worktree: Worktree, way: ResolveWay, base: string, force: boolean): Promise<void> {
  const res = await app.api.post<{ status?: GitStatus } | null>(`/v1/worktrees/${worktree.id}/changes/${way}`, force ? { base, force } : { base })
  app.setUi('projectId', worktree.projectId)
  app.setUi('worktreeByProject', worktree.projectId, worktree.id)
  app.showTool('changes')
  if (!res?.status?.operation) app.notify('info', way === 'rebase' ? `Rebased on ${base}.` : `Merged ${base} in.`)
}

/** Shows a worktree just created on the tool that was showing, or on the agent when that tool has nothing for it. */
export function openNewWorktree(app: App, worktree: Worktree): void {
  app.setUi('worktreeByProject', worktree.projectId, worktree.id)
  app.setUi('section', null)
  if (TOOLS.find((t) => t.id === app.tool())?.unavailable?.(app, worktree.id) != null) app.showTool('agent')
}

export async function restoreWorktree(app: App, worktree: Worktree): Promise<void> {
  try {
    await app.api.post(`/v1/worktrees/${worktree.id}/restore`)
    app.setUi('worktreeByProject', worktree.projectId, worktree.id)
    app.setUi('section', null)
  } catch (error) {
    app.fail(error)
  }
}

/** `confirmed` skips the dialog, for callers that already asked (an arm-to-confirm button). */
export async function deleteWorktree(app: App, worktree: Worktree, options: { confirmed?: boolean } = {}): Promise<void> {
  const kept = worktree.isPrimary ? 'The project folder is left as it is.' : `The ${worktree.branch} branch is kept.`
  const ok = options.confirmed || (await confirmAction(`Forget ${worktree.name} and its session history? ${kept}`, { title: 'Delete worktree', okLabel: 'Delete', danger: true }))
  if (ok) await app.api.del(`/v1/worktrees/${worktree.id}`).then(() => forgetWorktree(worktree.id), app.fail)
}

/** What a worktree's context menu offers, and for the row standing for a stack, delegating to it. Main, the project folder, stays, so it has nothing. */
export function worktreeMenu(app: App, worktree: Worktree, stackHome = false): ContextMenuItem[] {
  if (worktree.isPrimary) return []
  if (worktree.provisioning?.status === 'failed') return [{ label: 'Dismiss', icon: 'trash', danger: true, onSelect: () => void app.api.del(`/v1/worktrees/${worktree.id}`).catch(app.fail) }]
  if (worktree.provisioning) return [{ label: 'Creating…', disabled: true, onSelect: () => {} }]
  if (isArchiving(worktree.id)) return [{ label: 'Archiving…', disabled: true, onSelect: () => {} }]
  if (worktree.archivedAt != null) {
    return [
      { label: 'Restore', icon: 'undo', onSelect: () => void restoreWorktree(app, worktree) },
      'separator',
      { label: 'Delete', icon: 'trash', danger: true, onSelect: () => void deleteWorktree(app, worktree) },
    ]
  }
  const delegate: ContextMenuItem[] = stackHome && canStartSession(worktree)
    ? [{ label: 'Delegate…', icon: 'agent', title: 'Start Claude on a task, putting each part on the branch it belongs on', onSelect: () => app.setUi('delegateWorktreeId', worktree.id) }, 'separator']
    : []
  return [
    ...delegate,
    { label: 'Branch', icon: 'git-branch', onSelect: () => app.setUi({ newWorktreeProjectId: worktree.projectId, newWorktreeFrom: worktree.id }) },
    { label: 'Archive', icon: 'archive', onSelect: () => void archiveWorktree(app, worktree) },
  ]
}
