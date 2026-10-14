import { createSignal } from 'solid-js'
import type { GitStatus, Worktree } from '@gouda/protocol/domain.ts'
import { dockerArchiveConcern, type ArchiveConcern } from '@gouda/plugin-docker/client/archive.ts'
import { forgetWorktree } from '@gouda/plugin-docker/client/view-state.ts'
import type { ResolveWay } from '@gouda/plugin-github/client/pr/ResolveInWorktree.tsx'
import type { ContextMenuItem } from '@gouda/ui/kit.tsx'
import { ApiError } from '../api/client.ts'
import { TOOLS } from '../shell/ToolsRail.tsx'
import type { App } from './app.tsx'
import { confirmAction } from './dialogs.ts'

export type ArchivePrompt = { worktree: Worktree; concern: ArchiveConcern; resolve(choice: { stopContainers: boolean } | null): void }

const [prompt, setPrompt] = createSignal<ArchivePrompt | null>(null)
export const archivePrompt = prompt

const ask = (worktree: Worktree, concern: ArchiveConcern) =>
  new Promise<{ stopContainers: boolean } | null>((resolve) => setPrompt({ worktree, concern, resolve })).finally(() => setPrompt(null))

export async function archiveWorktree(app: App, worktree: Worktree): Promise<void> {
  const concern = await dockerArchiveConcern(app.api, worktree.id)
  let request = {}
  if (concern) {
    const choice = await ask(worktree, concern)
    if (!choice) return
    request = choice
  }
  try {
    await app.api.post(`/v1/worktrees/${worktree.id}/archive`, request)
    forgetWorktree(worktree.id)
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'worktree_dirty') return app.fail(error)
    const ok = await confirmAction(`${error.message} Archiving deletes them.`, { title: `Archive ${worktree.name}?`, okLabel: 'Archive anyway', danger: true })
    if (ok) await app.api.post(`/v1/worktrees/${worktree.id}/archive`, { ...request, force: true }).then(() => forgetWorktree(worktree.id), app.fail)
  }
}

/** Rebases `worktree` on `base` or merges `base` into it, then shows its Changes, where a conflict that stopped it waits. */
export async function resolveInWorktree(app: App, worktree: Worktree, way: ResolveWay, base: string, force: boolean): Promise<void> {
  const res = await app.api.post<{ status?: GitStatus } | null>(`/v1/worktrees/${worktree.id}/changes/${way}`, force ? { base, force } : { base })
  app.setUi('projectId', worktree.projectId)
  app.setUi('worktreeByProject', worktree.projectId, worktree.id)
  app.setUi({ tool: 'changes', section: null })
  if (!res?.status?.operation) app.notify('info', way === 'rebase' ? `Rebased on ${base}.` : `Merged ${base} in.`)
}

/** Shows a worktree just created on the tool that was showing, or on the agent when that tool has nothing for it. */
export function openNewWorktree(app: App, worktree: Worktree): void {
  app.setUi('worktreeByProject', worktree.projectId, worktree.id)
  app.setUi('section', null)
  if (TOOLS.find((t) => t.id === app.ui.tool)?.unavailable?.(app, worktree.id) != null) app.setUi('tool', 'agent')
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

/** What a worktree's context menu offers. Main, the project folder, stays, so it has nothing. */
export function worktreeMenu(app: App, worktree: Worktree): ContextMenuItem[] {
  if (worktree.isPrimary) return []
  if (worktree.provisioning?.status === 'failed') return [{ label: 'Dismiss', icon: 'trash', danger: true, onSelect: () => void app.api.del(`/v1/worktrees/${worktree.id}`).catch(app.fail) }]
  if (worktree.provisioning) return [{ label: 'Creating…', disabled: true, onSelect: () => {} }]
  if (worktree.archivedAt != null) {
    return [
      { label: 'Restore', icon: 'undo', onSelect: () => void restoreWorktree(app, worktree) },
      'separator',
      { label: 'Delete', icon: 'trash', danger: true, onSelect: () => void deleteWorktree(app, worktree) },
    ]
  }
  return [{ label: 'Archive', icon: 'archive', onSelect: () => void archiveWorktree(app, worktree) }]
}
