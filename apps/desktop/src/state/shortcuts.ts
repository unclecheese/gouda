import { OPEN_CONTEXT } from '@gouda/plugin-agents/client/commands.ts'
import { FIND_IN_FILES, GO_TO_FILE } from '@gouda/plugin-editor/client/commands.ts'
import { OPEN_PULL_REQUEST } from '@gouda/plugin-github/client/commands.ts'

/** A ⌘ shortcut, as the native menu names it. */
export type Shortcut = NamedShortcut | ProjectShortcut
type NamedShortcut = 'home' | 'palette' | 'settings' | 'new-session' | 'close-session' | 'pull-request' | 'context' | 'editor' | 'database' | 'api' | 'go-to-file' | 'find-in-files'
/** ⌘1 to ⌘9: the project at that place in the projects rail, top to bottom. */
type ProjectShortcut = `project-${number}`

/** How many projects, from the top of the rail, have a ⌘ number. */
const PROJECT_KEYS = 9

/**
 * Each shortcut's key after ⌘, `⇧` first when it takes Shift, and the palette command it runs, so a
 * shortcut and its palette entry are one command and the entry shows its keys. `label` names it where
 * there's no command to take a title from.
 */
const SHORTCUTS: Record<NamedShortcut, { keys: string; command?: string; label: string }> = {
  home: { keys: '0', command: 'home', label: 'Go to Home' },
  palette: { keys: 'k', label: 'Jump to…' },
  settings: { keys: ',', command: 'settings', label: 'Open settings' },
  'new-session': { keys: 't', command: 'new-session', label: 'New session' },
  'close-session': { keys: 'w', command: 'close-session', label: 'Close session, or the Editor’s tab' },
  'pull-request': { keys: '⇧r', command: OPEN_PULL_REQUEST, label: 'Open Pull request' },
  context: { keys: '⇧x', command: OPEN_CONTEXT, label: 'Open Context' },
  editor: { keys: '⇧e', command: 'tool.editor', label: 'Open Editor' },
  database: { keys: '⇧j', command: 'tool.database', label: 'Open Database' },
  api: { keys: '⇧h', command: 'tool.api', label: 'Open API' },
  'go-to-file': { keys: 'p', command: GO_TO_FILE, label: 'Go to file…' },
  'find-in-files': { keys: '⇧f', command: FIND_IN_FILES, label: 'Find in files…' },
}

/** How a shortcut's keys read, e.g. `⌘⇧D`. */
const keyCaps = (keys: string): string => `⌘${keys.toUpperCase()}`

/** Every ⌘ shortcut, in the order the menus list them, with its keys as they read and the command it runs. */
export const shortcutList = (): Array<{ shortcut: Shortcut; keys: string; command?: string; label: string }> =>
  Object.entries(SHORTCUTS).map(([shortcut, entry]) => ({ shortcut: shortcut as Shortcut, ...entry, keys: keyCaps(entry.keys) }))

/** The project shortcuts' keys as one row reads them. */
export const PROJECT_SHORTCUT_KEYS = `⌘1–⌘${PROJECT_KEYS}`

const BY_KEYS = new Map(Object.entries(SHORTCUTS).map(([shortcut, { keys }]) => [keys, shortcut as Shortcut]))
const HINTS = new Map(Object.values(SHORTCUTS).flatMap(({ keys, command }) => (command ? [[command, keyCaps(keys)]] : [])))

/** The shortcut a key press is, if it's one. */
export function shortcutOf(event: KeyboardEvent): Shortcut | undefined {
  if (!event.metaKey) return undefined
  const place = Number(event.key)
  if (!event.shiftKey && !event.altKey && Number.isInteger(place) && place >= 1 && place <= PROJECT_KEYS) return `project-${place}`
  return BY_KEYS.get(event.shiftKey ? `⇧${event.key.toLowerCase()}` : event.key)
}

/** Where in the projects rail a project shortcut goes, from 0 at the top, or null for any other shortcut. */
export function projectPlace(shortcut: Shortcut): number | null {
  const place = /^project-([1-9])$/.exec(shortcut)?.[1]
  return place && Number(place) <= PROJECT_KEYS ? Number(place) - 1 : null
}

/** The number after ⌘ that goes to the project at `place` in the rail, if it has one. */
export const projectKey = (place: number): string | null => (place >= 0 && place < PROJECT_KEYS ? String(place + 1) : null)

/** The palette command a shortcut runs, if it runs one. */
export const shortcutCommand = (shortcut: Shortcut): string | undefined => (named(shortcut) ? SHORTCUTS[shortcut].command : undefined)

const named = (shortcut: Shortcut): shortcut is NamedShortcut => Object.hasOwn(SHORTCUTS, shortcut)

/** The keys that run palette command `id`, as its row shows them, e.g. `⌘⇧D`. */
export const shortcutHint = (id: string): string | undefined => HINTS.get(id)
