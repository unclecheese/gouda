import type { Worktree } from '@gouda/protocol/domain.ts'
import type { ContextMenuItem } from '@gouda/ui/kit.tsx'
import { ApiError } from '../api/client.ts'
import type { App } from './app.tsx'
import { confirmAction } from './dialogs.ts'

export async function archiveWorktree(app: App, worktree: Worktree): Promise<void> {
  try {
    await app.api.post(`/v1/worktrees/${worktree.id}/archive`)
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'worktree_dirty') return app.fail(error)
    const ok = await confirmAction(`${error.message} Archiving deletes them.`, { title: `Archive ${worktree.name}?`, okLabel: 'Archive anyway', danger: true })
    if (ok) await app.api.post(`/v1/worktrees/${worktree.id}/archive`, { force: true }).catch(app.fail)
  }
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
  if (ok) await app.api.del(`/v1/worktrees/${worktree.id}`).catch(app.fail)
}

export function worktreeMenu(app: App, worktree: Worktree): ContextMenuItem[] {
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
