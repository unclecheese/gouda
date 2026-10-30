import { disable, enable, isEnabled } from '@tauri-apps/plugin-autostart'
import { createResource, createSignal, For, Match, Show, Switch, type JSX } from 'solid-js'
import { BYPASS_PERMISSIONS, BYPASS_WARNING, PERMISSION_MODES, permissionModeLabel, type Settings, type SweptWorktree } from '@gouda/protocol/domain.ts'
import { Button, Dialog, Field, TextInput } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { inTauri } from '../state/dialogs.ts'
import type { SettingsPageId } from '../state/ui.ts'
import { McpSettings } from './McpSettings.tsx'
import { NotificationSettings } from './NotificationSettings.tsx'
import { SettingsRail, type SettingsGroup } from './SettingsRail.tsx'
import { ShortcutsSettings } from './ShortcutsSettings.tsx'

/** Settings' pages, in the groups the rail lists them under. */
export const SETTINGS_GROUPS: SettingsGroup<SettingsPageId>[] = [
  {
    label: 'General',
    pages: [
      { id: 'general', title: 'General', icon: 'settings' },
      { id: 'notifications', title: 'Notifications', icon: 'bell', lede: 'A notification shows when you aren’t looking at the session, and clicking it takes you there.' },
      { id: 'shortcuts', title: 'Keyboard shortcuts', icon: 'keyboard', lede: 'Each ⌘ shortcut runs the palette command named here.' },
    ],
  },
  {
    label: 'Agents',
    pages: [
      { id: 'claude', title: 'Claude', icon: 'agent' },
      {
        id: 'context',
        title: 'Global context',
        icon: 'context',
        lede: 'Told to Claude in every session, in every project. A project’s Main has notes for its own sessions, and each worktree’s Context tool has notes for that worktree.',
      },
      { id: 'mcp', title: 'MCP servers', icon: 'server', lede: 'The servers a worktree’s Claude sessions load beside Gouda’s own, from Claude Code’s config.' },
    ],
  },
  {
    label: 'Connections',
    pages: [
      { id: 'github', title: 'GitHub', icon: 'github' },
      { id: 'services', title: 'Services', icon: 'api' },
    ],
  },
  {
    label: 'Features',
    pages: [
      { id: 'worktrees', title: 'Worktrees', icon: 'git-branch' },
      { id: 'docker', title: 'Docker', icon: 'docker' },
    ],
  },
]

const PAGES = SETTINGS_GROUPS.flatMap((group) => group.pages)

export function SettingsDialog(props: { github: () => JSX.Element; services: () => JSX.Element; docker: () => JSX.Element }) {
  const app = useApp()
  const [settings, { mutate }] = createResource(() => app.api.get<Settings>('/v1/settings'))
  const [error, setError] = createSignal<string | null>(null)
  const close = () => app.setUi('settingsOpen', false)
  const page = () => PAGES.find((p) => p.id === app.ui.settingsPage) ?? PAGES[0]!
  const open = (id: SettingsPageId) => {
    setError(null)
    app.setUi('settingsPage', id)
  }

  const save = async (key: keyof Settings, value: string | boolean) => {
    if ((settings()?.[key] ?? '') === (typeof value === 'string' ? value.trim() : value)) return
    try {
      mutate(await app.api.patch<Settings>('/v1/settings', { [key]: value }))
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }
  const loaded = (body: (s: Settings) => JSX.Element) => <Show when={settings()}>{(s) => body(s())}</Show>

  return (
    <Dialog title="Settings" onClose={close} class="settings-dialog" footer={<Button variant="filled" onClick={close}>done</Button>}>
      <SettingsRail label="Settings pages" groups={SETTINGS_GROUPS} current={page().id} onOpen={open} />
      <section class="settings-page" aria-label={page().title}>
        <h2 class="settings-page-title">{page().title}</h2>
        <Show when={page().lede}><p class="settings-page-lede">{page().lede}</p></Show>
        <Show when={error()}><span class="g-field-error" role="alert">{error()}</span></Show>
        <Switch>
          <Match when={page().id === 'general'}>
            {loaded((s) => (
              <>
                <Show when={inTauri()}>
                  <OpenAtLogin onError={setError} />
                </Show>
                <label class="g-check">
                  <input type="checkbox" checked={s.keepAwake !== false} onChange={(e) => save('keepAwake', e.currentTarget.checked)} />
                  Keep the Mac awake while Claude or a run is working
                </label>
              </>
            ))}
          </Match>
          <Match when={page().id === 'notifications'}>
            {loaded((s) => <NotificationSettings settings={s} save={save} onError={setError} />)}
          </Match>
          <Match when={page().id === 'shortcuts'}>
            <ShortcutsSettings />
          </Match>
          <Match when={page().id === 'claude'}>
            {loaded((s) => (
              <>
                <Field label="Claude CLI" hint="Leave blank to find `claude` on your login shell's PATH.">
                  <TextInput placeholder="claude" value={s.claudePath ?? ''} onChange={(e) => save('claudePath', e.currentTarget.value)} />
                </Field>
                <Field
                  label="Permission mode for new sessions"
                  hint={s.claudePermissionMode === BYPASS_PERMISSIONS
                    ? `${BYPASS_WARNING}, in every new session.`
                    : 'Claude’s default is the one your Claude Code settings choose. Each session can change its own from the composer. Workflow steps keep theirs.'}
                >
                  <select class="g-input" value={s.claudePermissionMode ?? ''} onChange={(e) => save('claudePermissionMode', e.currentTarget.value)}>
                    <option value="">Claude’s default</option>
                    <For each={PERMISSION_MODES}>
                      {(mode) => <option value={mode.id}>{permissionModeLabel(mode)}</option>}
                    </For>
                  </select>
                </Field>
                <Field label="Browser for Claude" hint="Gouda uses Google Chrome or Chromium. Without either, give the path to another Chromium browser's executable, such as Brave or Edge.">
                  <TextInput placeholder="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" value={s.browserPath ?? ''} onChange={(e) => save('browserPath', e.currentTarget.value)} />
                </Field>
              </>
            ))}
          </Match>
          <Match when={page().id === 'context'}>
            {loaded((s) => (
              <textarea
                class="g-input settings-context"
                aria-label="Global context"
                spellcheck={false}
                placeholder={'Write NZ English.\nPrefer small commits.'}
                value={s.globalContext ?? ''}
                onChange={(e) => save('globalContext', e.currentTarget.value)}
              />
            ))}
          </Match>
          <Match when={page().id === 'mcp'}>
            <McpSettings />
          </Match>
          <Match when={page().id === 'github'}>{props.github()}</Match>
          <Match when={page().id === 'services'}>{props.services()}</Match>
          <Match when={page().id === 'worktrees'}>
            {loaded((s) => (
              <>
                <Field
                  label="Create worktree command"
                  hint={<>Blank uses <code>git worktree add {'{path}'} -b {'{branch}'} {'{base}'}</code>. Placeholders: {'{branch} {path} {repo_path} {base}'}. It can put the worktree anywhere; Gouda asks git where it landed.</>}
                >
                  <TextInput placeholder="git worktree add {path} -b {branch} {base}" value={s.createWorktreeCommand ?? ''} onChange={(e) => save('createWorktreeCommand', e.currentTarget.value)} />
                </Field>
                <Field label="Remove worktree command" hint={<>Blank uses <code>git worktree remove {'{path}'}</code>.</>}>
                  <TextInput placeholder="git worktree remove {path}" value={s.removeWorktreeCommand ?? ''} onChange={(e) => save('removeWorktreeCommand', e.currentTarget.value)} />
                </Field>
                <label class="g-check">
                  <input type="checkbox" checked={s.sweepMergedWorktrees !== false} onChange={(e) => save('sweepMergedWorktrees', e.currentTarget.checked)} />
                  Remove merged worktrees Gouda doesn’t track
                </label>
                <CleanUpWorktrees onError={setError} />
              </>
            ))}
          </Match>
          <Match when={page().id === 'docker'}>
            {props.docker()}
            {loaded((s) => (
              <>
                <label class="g-check">
                  <input type="checkbox" checked={s.dockerConfirmDestructive !== false} onChange={(e) => save('dockerConfirmDestructive', e.currentTarget.checked)} />
                  Ask twice before destructive actions
                </label>
                <label class="g-check">
                  <input type="checkbox" checked={s.dockerShowStopped !== false} onChange={(e) => save('dockerShowStopped', e.currentTarget.checked)} />
                  Show stopped containers in the Docker list
                </label>
              </>
            ))}
          </Match>
        </Switch>
      </section>
    </Dialog>
  )
}

/** Whether Gouda opens at login, hidden in the menu bar. The system's login items hold it, not Gouda's settings. */
/** Sweeps merged worktrees now, and says how many went. */
function CleanUpWorktrees(props: { onError(message: string | null): void }) {
  const app = useApp()
  const [busy, setBusy] = createSignal(false)
  const [swept, setSwept] = createSignal<SweptWorktree[] | null>(null)
  const run = async () => {
    setBusy(true)
    try {
      setSwept(await app.api.post<SweptWorktree[]>('/v1/worktrees/sweep'))
      props.onError(null)
    } catch (e) {
      props.onError(`Couldn’t clean up worktrees: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div class="settings-sweep">
      <span class="g-field-hint">
        Every six hours, from each project’s worktrees folder, once a worktree’s branch is merged into the default branch and git hasn’t touched it for a day. Branches stay, and git keeps
        any with uncommitted or untracked files. Clean up now takes those untouched for an hour.
      </span>
      <div class="settings-sweep-row">
        <Button disabled={busy()} onClick={run}>{busy() ? 'Cleaning up…' : 'Clean up now'}</Button>
        <Show when={swept()}>
          {(list) => (
            <span role="status" title={list().map((w) => w.path).join('\n')}>
              {list().length ? `Removed ${list().length} worktree${list().length === 1 ? '' : 's'}.` : 'Nothing to remove.'}
            </span>
          )}
        </Show>
      </div>
    </div>
  )
}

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
