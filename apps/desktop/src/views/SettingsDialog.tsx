import { disable, enable, isEnabled } from '@tauri-apps/plugin-autostart'
import { createResource, createSignal, For, Show, type JSX } from 'solid-js'
import { BYPASS_PERMISSIONS, BYPASS_WARNING, PERMISSION_MODES, permissionModeLabel, type Settings } from '@gouda/protocol/domain.ts'
import { Button, Dialog, Field, Label, TextInput } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { inTauri } from '../state/dialogs.ts'
import { NotificationSettings } from './NotificationSettings.tsx'

export function SettingsDialog(props: { github: () => JSX.Element; services: () => JSX.Element; docker: () => JSX.Element }) {
  const app = useApp()
  const [settings, { mutate }] = createResource(() => app.api.get<Settings>('/v1/settings'))
  const [error, setError] = createSignal<string | null>(null)
  const close = () => app.setUi('settingsOpen', false)

  const save = async (key: keyof Settings, value: string | boolean) => {
    if ((settings()?.[key] ?? '') === (typeof value === 'string' ? value.trim() : value)) return
    try {
      mutate(await app.api.patch<Settings>('/v1/settings', { [key]: value }))
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <Dialog title="Settings" onClose={close} width={540} footer={<Button variant="filled" onClick={close}>done</Button>}>
      <Show when={error()}><span class="g-field-error">{error()}</span></Show>
      <section style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
        <Label>GitHub</Label>
        {props.github()}
      </section>
      <section style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
        <Label>Services</Label>
        {props.services()}
      </section>
      <Show when={settings()}>
        {(s) => (
          <>
            <section style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
              <Label>Agent</Label>
              <Field label="Claude CLI" hint="Leave blank to find `claude` on your login shell's PATH.">
                <TextInput placeholder="claude" value={s().claudePath ?? ''} onChange={(e) => save('claudePath', e.currentTarget.value)} />
              </Field>
              <Field label="Browser for Claude" hint="Gouda uses Google Chrome or Chromium. Without either, give the path to another Chromium browser's executable, such as Brave or Edge.">
                <TextInput placeholder="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" value={s().browserPath ?? ''} onChange={(e) => save('browserPath', e.currentTarget.value)} />
              </Field>
              <Field
                label="Permission mode for new sessions"
                hint={s().claudePermissionMode === BYPASS_PERMISSIONS
                  ? `${BYPASS_WARNING}, in every new session.`
                  : 'Claude’s default is the one your Claude Code settings choose. Each session can change its own from the composer. Workflow steps keep theirs.'}
              >
                <select class="g-input" value={s().claudePermissionMode ?? ''} onChange={(e) => save('claudePermissionMode', e.currentTarget.value)}>
                  <option value="">Claude’s default</option>
                  <For each={PERMISSION_MODES}>
                    {(mode) => <option value={mode.id}>{permissionModeLabel(mode)}</option>}
                  </For>
                </select>
              </Field>
            </section>
            <Field
              label="Create worktree command"
              hint={<>Blank uses <code>git worktree add {'{path}'} -b {'{branch}'} {'{base}'}</code>. Placeholders: {'{branch} {path} {repo_path} {base}'}. It can put the worktree anywhere; Gouda asks git where it landed.</>}
            >
              <TextInput placeholder="git worktree add {path} -b {branch} {base}" value={s().createWorktreeCommand ?? ''} onChange={(e) => save('createWorktreeCommand', e.currentTarget.value)} />
            </Field>
            <Field label="Remove worktree command" hint={<>Blank uses <code>git worktree remove {'{path}'}</code>.</>}>
              <TextInput placeholder="git worktree remove {path}" value={s().removeWorktreeCommand ?? ''} onChange={(e) => save('removeWorktreeCommand', e.currentTarget.value)} />
            </Field>
            <Show when={inTauri()}>
              <OpenAtLogin onError={setError} />
            </Show>
            <label class="g-check">
              <input type="checkbox" checked={s().keepAwake !== false} onChange={(e) => save('keepAwake', e.currentTarget.checked)} />
              Keep the Mac awake while Claude or a run is working
            </label>
            <section style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
              <Label>Notifications</Label>
              <NotificationSettings settings={s()} save={save} onError={setError} />
            </section>
            <section style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
              <Label>Docker</Label>
              {props.docker()}
              <label class="g-check">
                <input type="checkbox" checked={s().dockerConfirmDestructive !== false} onChange={(e) => save('dockerConfirmDestructive', e.currentTarget.checked)} />
                Ask twice before destructive actions
              </label>
              <label class="g-check">
                <input type="checkbox" checked={s().dockerShowStopped !== false} onChange={(e) => save('dockerShowStopped', e.currentTarget.checked)} />
                Show stopped containers in the Docker list
              </label>
            </section>
          </>
        )}
      </Show>
    </Dialog>
  )
}

/** Whether Gouda opens at login, hidden in the menu bar. The system's login items hold it, not Gouda's settings. */
function OpenAtLogin(props: { onError(message: string | null): void }) {
  const [enabled, { mutate, refetch }] = createResource(() => isEnabled().catch(() => false))
  const save = async (input: HTMLInputElement) => {
    const on = input.checked
    try {
      await (on ? enable() : disable())
      mutate(on)
      props.onError(null)
    } catch (e) {
      input.checked = (await refetch()) === true
      props.onError(`Couldn’t change opening at login: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return (
    <label class="g-check">
      <input type="checkbox" checked={enabled() === true} onChange={(e) => save(e.currentTarget)} />
      Open at login, in the menu bar
    </label>
  )
}
