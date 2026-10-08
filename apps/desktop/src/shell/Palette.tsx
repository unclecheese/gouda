import { createEffect, onCleanup, Show } from 'solid-js'
import { Palette as CommandPalette } from '@gouda/ui/palette/Palette.tsx'
import { useApp } from '../state/app.tsx'
import { coreCommands, navigationCommands, pluginCommands, shellContext } from '../state/commands.ts'
import { shortcutHint } from '../state/shortcuts.ts'

/** ⌘K over the app's command registry, holding the shell's and the plugins' commands while it's mounted. */
export function Palette() {
  const app = useApp()
  onCleanup(app.commands.register(...coreCommands(), ...pluginCommands(app)))
  createEffect(() => onCleanup(app.commands.register(...navigationCommands(app.data.projects, app.data.worktrees))))
  return (
    <Show when={app.ui.palette} keyed>
      {(open) => (
        <CommandPalette
          commands={app.commands.commands()}
          context={shellContext(app)}
          at={open.at}
          shortcut={(command) => shortcutHint(command.id)}
          onClose={() => app.setUi('palette', null)}
        />
      )}
    </Show>
  )
}
