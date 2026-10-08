import { OPEN_CONTEXT } from '@gouda/plugin-agents/client/commands.ts'
import { FIND_IN_FILES, GO_TO_FILE } from '@gouda/plugin-editor/client/commands.ts'
import { OPEN_PULL_REQUEST } from '@gouda/plugin-github/client/commands.ts'
import { OPEN_NOTES } from '@gouda/plugin-notes/client/commands.ts'

/** A ⌘ shortcut, as the native menu names it. */
export type Shortcut = 'palette' | 'settings' | 'new-session' | 'close-session' | 'notes' | 'pull-request' | 'context' | 'editor' | 'database' | 'go-to-file' | 'find-in-files'

/**
 * Each shortcut's key after ⌘, `⇧` first when it takes Shift, and the palette command it runs, so a
 * shortcut and its palette entry are one command and the entry shows its keys.
 */
const SHORTCUTS: Record<Shortcut, { keys: string; command?: string }> = {
  palette: { keys: 'k' },
  settings: { keys: ',', command: 'settings' },
  'new-session': { keys: 't', command: 'new-session' },
  'close-session': { keys: 'w', command: 'close-session' },
  notes: { keys: '⇧d', command: OPEN_NOTES },
  'pull-request': { keys: '⇧r', command: OPEN_PULL_REQUEST },
  context: { keys: '⇧x', command: OPEN_CONTEXT },
  editor: { keys: '⇧e', command: 'tool.editor' },
  database: { keys: '⇧j', command: 'tool.database' },
  'go-to-file': { keys: 'p', command: GO_TO_FILE },
  'find-in-files': { keys: '⇧f', command: FIND_IN_FILES },
}

const BY_KEYS = new Map(Object.entries(SHORTCUTS).map(([shortcut, { keys }]) => [keys, shortcut as Shortcut]))
const HINTS = new Map(Object.values(SHORTCUTS).flatMap(({ keys, command }) => (command ? [[command, `⌘${keys.toUpperCase()}`]] : [])))

/** The shortcut a key press is, if it's one. */
export const shortcutOf = (event: KeyboardEvent): Shortcut | undefined =>
  event.metaKey ? BY_KEYS.get(event.shiftKey ? `⇧${event.key.toLowerCase()}` : event.key) : undefined

/** The palette command a shortcut runs, if it runs one. */
export const shortcutCommand = (shortcut: Shortcut): string | undefined => SHORTCUTS[shortcut].command

/** The keys that run palette command `id`, as its row shows them, e.g. `⌘⇧D`. */
export const shortcutHint = (id: string): string | undefined => HINTS.get(id)
