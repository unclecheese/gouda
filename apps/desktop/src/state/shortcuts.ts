import { OPEN_CONTEXT } from '@gouda/plugin-agents/client/commands.ts'
import { FIND_IN_FILES, GO_TO_FILE } from '@gouda/plugin-editor/client/commands.ts'
import { OPEN_PULL_REQUEST } from '@gouda/plugin-github/client/commands.ts'
import { OPEN_NOTES } from '@gouda/plugin-notes/client/commands.ts'

/** A ⌘ shortcut, as the native menu names it. */
export type Shortcut = 'palette' | 'settings' | 'new-session' | 'close-session' | 'notes' | 'pull-request' | 'context' | 'editor' | 'database' | 'go-to-file' | 'find-in-files'

/**
 * Each shortcut's key after ⌘, `⇧` first when it takes Shift, and the palette command it runs, so a
 * shortcut and its palette entry are one command and the entry shows its keys. `label` names it where
 * there's no command to take a title from.
 */
const SHORTCUTS: Record<Shortcut, { keys: string; command?: string; label: string }> = {
  palette: { keys: 'k', label: 'Jump to…' },
  settings: { keys: ',', command: 'settings', label: 'Open settings' },
  'new-session': { keys: 't', command: 'new-session', label: 'New session' },
  'close-session': { keys: 'w', command: 'close-session', label: 'Close session, or the Editor’s tab' },
  notes: { keys: '⇧d', command: OPEN_NOTES, label: 'Open Notes' },
  'pull-request': { keys: '⇧r', command: OPEN_PULL_REQUEST, label: 'Open Pull request' },
  context: { keys: '⇧x', command: OPEN_CONTEXT, label: 'Open Context' },
  editor: { keys: '⇧e', command: 'tool.editor', label: 'Open Editor' },
  database: { keys: '⇧j', command: 'tool.database', label: 'Open Database' },
  'go-to-file': { keys: 'p', command: GO_TO_FILE, label: 'Go to file…' },
  'find-in-files': { keys: '⇧f', command: FIND_IN_FILES, label: 'Find in files…' },
}

/** How a shortcut's keys read, e.g. `⌘⇧D`. */
const keyCaps = (keys: string): string => `⌘${keys.toUpperCase()}`

/** Every ⌘ shortcut, in the order the menus list them, with its keys as they read and the command it runs. */
export const shortcutList = (): Array<{ shortcut: Shortcut; keys: string; command?: string; label: string }> =>
  Object.entries(SHORTCUTS).map(([shortcut, entry]) => ({ shortcut: shortcut as Shortcut, ...entry, keys: keyCaps(entry.keys) }))

const BY_KEYS = new Map(Object.entries(SHORTCUTS).map(([shortcut, { keys }]) => [keys, shortcut as Shortcut]))
const HINTS = new Map(Object.values(SHORTCUTS).flatMap(({ keys, command }) => (command ? [[command, keyCaps(keys)]] : [])))

/** The shortcut a key press is, if it's one. */
export const shortcutOf = (event: KeyboardEvent): Shortcut | undefined =>
  event.metaKey ? BY_KEYS.get(event.shiftKey ? `⇧${event.key.toLowerCase()}` : event.key) : undefined

/** The palette command a shortcut runs, if it runs one. */
export const shortcutCommand = (shortcut: Shortcut): string | undefined => SHORTCUTS[shortcut].command

/** The keys that run palette command `id`, as its row shows them, e.g. `⌘⇧D`. */
export const shortcutHint = (id: string): string | undefined => HINTS.get(id)
