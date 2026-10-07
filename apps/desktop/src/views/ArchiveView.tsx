import { For, Show } from 'solid-js'
import { Button, ConfirmButton, EmptyState, Label } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { deleteWorktree, restoreWorktree } from '../state/worktrees.ts'
import { relativeTime } from './time.ts'

const ago = (at: number) => {
  const rel = relativeTime(at)
  return rel === 'now' ? 'just now' : `${rel} ago`
}

export function ArchiveView() {
  const app = useApp()
  const archived = () =>
    app.projectWorktrees().filter((w) => w.archivedAt != null).sort((a, b) => b.archivedAt! - a.archivedAt!)
  return (
    <div style={{ flex: 1, 'min-height': 0, display: 'flex', 'flex-direction': 'column' }}>
      <div class="main-header">
        <span class="main-title">Archive</span>
        <Show when={app.project()}>{(p) => <span class="branch-pill">{p().name}</span>}</Show>
      </div>
      <Show when={archived().length} fallback={<EmptyState icon="archive" title="Nothing archived" body="Archived worktrees show up here. Their session history is kept." />}>
        <div style={{ flex: 1, overflow: 'auto', padding: '18px 20px', display: 'flex', 'flex-direction': 'column', gap: '8px', 'max-width': '880px' }}>
          <Label>{archived().length} archived</Label>
          <For each={archived()}>
            {(worktree) => (
              <div style={{
                display: 'flex', 'align-items': 'center', gap: '12px', padding: '10px 12px', 'border-radius': '8px',
                border: '1px solid var(--stroke-soft)', background: 'var(--surface-low)',
              }}>
                <span class="wt-bar" data-group="archived" style={{ 'align-self': 'stretch' }} />
                <div style={{ flex: 1, 'min-width': 0, display: 'flex', 'flex-direction': 'column', gap: '4px' }}>
                  <span class="wt-name">{worktree.name}</span>
                  <span class="wt-meta">{worktree.branch} · archived {ago(worktree.archivedAt!)}</span>
                </div>
                <Button icon="undo" onClick={() => void restoreWorktree(app, worktree)}>restore</Button>
                <ConfirmButton icon="trash" confirmLabel="Delete worktree?" title="Forget this worktree and its session history" onConfirm={() => void deleteWorktree(app, worktree, { confirmed: true })}>delete</ConfirmButton>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}
