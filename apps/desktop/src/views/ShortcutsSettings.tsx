import { For } from 'solid-js'
import { Kbd, Label } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import { PROJECT_SHORTCUT_KEYS, shortcutList } from '../state/shortcuts.ts'

const IN_A_SESSION: Array<[keys: string, does: string]> = [
  ['⏎', 'Send the prompt, or queue it while Claude works'],
  ['⇧⏎', 'Start a new line'],
  ['Esc', 'Interrupt Claude'],
  ['1–9', 'Answer the question or permission Claude is waiting on'],
  ['⇧ click', 'Step the effort or permission mode back'],
]

/** The ⌘ shortcuts, each named by the palette command it runs, and the keys a session takes. */
export function ShortcutsSettings() {
  const app = useApp()
  const title = (command: string | undefined, label: string) => app.commands.commands().find((c) => c.id === command)?.title ?? label
  return (
    <>
      <section class="settings-list" aria-label="Shortcuts">
        <For each={shortcutList()}>
          {(entry) => (
            <div class="settings-row">
              <span class="settings-row-name">{title(entry.command, entry.label)}</span>
              <Kbd>{entry.keys}</Kbd>
            </div>
          )}
        </For>
        <div class="settings-row">
          <span class="settings-row-name">Switch to a project, top to bottom in the rail</span>
          <Kbd>{PROJECT_SHORTCUT_KEYS}</Kbd>
        </div>
      </section>
      <Label>In a session</Label>
      <section class="settings-list" aria-label="In a session">
        <For each={IN_A_SESSION}>
          {([keys, does]) => (
            <div class="settings-row">
              <span class="settings-row-name">{does}</span>
              <Kbd>{keys}</Kbd>
            </div>
          )}
        </For>
      </section>
    </>
  )
}
