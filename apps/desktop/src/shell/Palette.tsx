import { createEffect, onCleanup, Show } from 'solid-js'
import { Palette as CommandPalette } from '@gouda/ui/palette/Palette.tsx'
import { useApp } from '../state/app.tsx'
import { coreCommands, navigationCommands, shellContext } from '../state/commands.ts'

/** ⌘K over the app's command registry, holding the shell's own commands while it's mounted. */
export function Palette() {
  const app = useApp()
  onCleanup(app.commands.register(...coreCommands()))
  createEffect(() => onCleanup(app.commands.register(...navigationCommands(app.data.projects, app.data.worktrees))))
  return (
    <Show when={app.ui.palette} keyed>
      {(open) => (
        <CommandPalette
          commands={app.commands.commands()}
          context={shellContext(app)}
          at={open.at}
          onClose={() => app.setUi('palette', null)}
        />
      )}
    </Show>
  )
}
