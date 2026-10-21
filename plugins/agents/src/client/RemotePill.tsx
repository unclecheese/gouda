import { createSignal, Show } from 'solid-js'
import type { RemoteControl } from '@gouda/protocol/domain.ts'
import { Icon, StatusDot } from '@gouda/ui/kit.tsx'

/**
 * The Remote Control toggle beside attach. It shares the session to claude.ai and the Claude app, shows whether
 * Claude is connected there, and links to the session there while it's shared.
 */
export function RemotePill(props: { remote?: RemoteControl; disabled?: boolean; onToggle(enabled: boolean): Promise<void>; onOpen(url: string): void }) {
  const [busy, setBusy] = createSignal(false)
  const connected = () => props.remote?.state === 'connected'
  const toggle = async () => {
    setBusy(true)
    try {
      await props.onToggle(props.remote == null)
    } finally {
      setBusy(false)
    }
  }
  const title = () => {
    if (busy()) return props.remote ? 'Stopping Remote Control…' : 'Starting Remote Control…'
    if (!props.remote) return 'Remote Control: carry on this session from claude.ai or the Claude app'
    return connected() ? 'Shared to claude.ai. Click to stop sharing.' : `Remote Control is ${props.remote.state}. Click to stop sharing.`
  }
  return (
    <>
      <button
        type="button"
        class="attach-pill remote-pill"
        aria-pressed={props.remote != null}
        disabled={props.disabled || busy()}
        title={title()}
        onClick={() => void toggle()}
      >
        <Show when={props.remote || busy()} fallback={<Icon name="globe" size={12} stroke={2.2} />}>
          <StatusDot tone={busy() ? 'muted' : connected() ? 'ok' : 'warn'} />
        </Show>
        remote
      </button>
      <Show when={props.remote}>
        {(remote) => (
          <button type="button" class="remote-open" aria-label="Open on claude.ai" title={remote().url} onClick={() => props.onOpen(remote().url)}>
            <Icon name="external-link" size={12} stroke={2.2} />
          </button>
        )}
      </Show>
    </>
  )
}
