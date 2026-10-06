import { createEffect, Show } from 'solid-js'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { Button, Icon, Spinner } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'

export function Provisioning(props: { worktree: Worktree }) {
  const app = useApp()
  let logRef: HTMLPreElement | undefined
  const p = () => props.worktree.provisioning!
  createEffect(() => {
    p().log
    if (logRef) logRef.scrollTop = logRef.scrollHeight
  })
  const dismiss = async () => {
    await app.api.del(`/v1/worktrees/${props.worktree.id}`).catch(app.fail)
  }
  return (
    <div style={{ flex: 1, 'min-height': 0, display: 'flex', 'flex-direction': 'column', gap: '12px', padding: '22px 28px' }}>
      <div style={{ display: 'flex', 'align-items': 'center', gap: '10px', 'font-size': '12.5px' }}>
        <Show when={p().status === 'running'} fallback={<Icon name="alert" size={14} style={{ color: 'var(--bad)' }} />}>
          <Spinner />
        </Show>
        <span style={{ color: p().status === 'failed' ? 'var(--bad)' : 'var(--ink)' }}>
          {p().status === 'running' ? `Creating ${props.worktree.branch}…` : p().error}
        </span>
        <Show when={p().status === 'failed'}>
          <span style={{ 'margin-left': 'auto' }}><Button icon="trash" onClick={() => void dismiss()}>dismiss</Button></span>
        </Show>
      </div>
      <pre
        ref={logRef}
        style={{
          flex: 1, margin: 0, overflow: 'auto', padding: '12px 14px', 'font-size': '11.5px', 'line-height': 1.55,
          background: 'var(--surface-lowest)', border: '1px solid var(--stroke-soft)', 'border-radius': '8px',
          color: 'var(--muted)', 'white-space': 'pre-wrap', 'user-select': 'text',
        }}
      >
        {p().log || ' '}
      </pre>
    </div>
  )
}
