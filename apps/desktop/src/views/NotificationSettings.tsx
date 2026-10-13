import { createSignal, For, Show } from 'solid-js'
import type { Settings } from '@gouda/protocol/domain.ts'
import { Button } from '@gouda/ui/kit.tsx'
import { inTauri } from '../state/dialogs.ts'
import { sendTestNotice } from '../state/notifications.ts'

const BANNERS: Array<{ key: keyof Settings; label: string }> = [
  { key: 'notifyNeedsInput', label: 'When a session needs you' },
  { key: 'notifyFinished', label: 'When a session finishes a turn' },
  { key: 'notifyError', label: 'When a session fails' },
]

/** The switches for macOS notifications, the Dock badge and the chime. Each is on unless turned off. */
export function NotificationSettings(props: { settings: Settings; save(key: keyof Settings, value: boolean): void; onError(message: string): void }) {
  const [tested, setTested] = createSignal(false)
  const test = () => sendTestNotice().then(
    (shown) => (shown ? setTested(true) : props.onError('macOS didn’t take the notification. Check Gouda is allowed to notify in System Settings.')),
    (error: unknown) => props.onError(error instanceof Error ? error.message : String(error)),
  )
  const check = (key: keyof Settings, label: string) => (
    <label class="g-check">
      <input type="checkbox" checked={props.settings[key] !== false} onChange={(e) => props.save(key, e.currentTarget.checked)} />
      {label}
    </label>
  )
  return (
    <>
      <span class="g-field-hint">A notification shows when you aren’t looking at the session, and clicking it takes you there.</span>
      <For each={BANNERS}>{(banner) => check(banner.key, banner.label)}</For>
      {check('dockBadge', 'Count worktrees waiting on you on the Dock icon')}
      {check('needsInputSound', 'Chime when a session needs you')}
      <Show when={inTauri()}>
        <div>
          <Button variant="outline" icon="bell" onClick={() => void test()}>{tested() ? 'sent' : 'send a test'}</Button>
        </div>
      </Show>
    </>
  )
}
