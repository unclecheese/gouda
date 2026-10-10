// A worktree's open tabs and the active one, kept in local storage so coming back to the worktree
// restores them.
import { readStored, writeStored } from './storage.ts'

/** An ephemeral tab is a preview: italic, and replaced by the next preview unless pinned. */
export type OpenTab = { path: string; ephemeral: boolean }
export type OpenTabs = { files: OpenTab[]; active: string | null }

const KEY_PREFIX = 'gouda.editor.tabs.'
const MAX_BYTES = 32 * 1024

export const noTabs: OpenTabs = { files: [], active: null }

/** Opens or activates `path`. A preview takes the place of the current preview tab. */
export function openTab(tabs: OpenTabs, path: string, ephemeral: boolean): OpenTabs {
  if (tabs.files.some((tab) => tab.path === path)) return { files: ephemeral ? tabs.files : pin(tabs.files, path), active: path }
  const opened = { path, ephemeral }
  const preview = ephemeral ? tabs.files.findIndex((tab) => tab.ephemeral) : -1
  const files = preview < 0 ? [...tabs.files, opened] : tabs.files.map((tab, index) => (index === preview ? opened : tab))
  return { files, active: path }
}

export function pinTab(tabs: OpenTabs, path: string): OpenTabs {
  return tabs.files.some((tab) => tab.path === path && tab.ephemeral) ? { ...tabs, files: pin(tabs.files, path) } : tabs
}

/** Closes `path`. Closing the active tab activates its neighbour. */
export function closeTab(tabs: OpenTabs, path: string): OpenTabs {
  const index = tabs.files.findIndex((tab) => tab.path === path)
  const files = tabs.files.filter((tab) => tab.path !== path)
  if (tabs.active !== path) return { files, active: tabs.active }
  return { files, active: files[Math.min(index, files.length - 1)]?.path ?? null }
}

/** Whether `path` is `prefix` or inside it. */
export const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`)

/** Where `path` is once `from` is renamed to `to`. */
export const movedPath = (path: string, from: string, to: string) => (under(path, from) ? to + path.slice(from.length) : path)

/**
 * Follows `from` being renamed to `to`, keeping each tab's place and preview state. Any tab already
 * at or under `to` was for a file that has gone, so it gives way.
 */
export function renameTabs(tabs: OpenTabs, from: string, to: string): OpenTabs {
  const files = tabs.files.filter((tab) => !under(tab.path, to)).map((tab) => ({ ...tab, path: movedPath(tab.path, from, to) }))
  const active = tabs.active === null ? null : movedPath(tabs.active, from, to)
  return { files, active: files.some((tab) => tab.path === active) ? active : (files[0]?.path ?? null) }
}

/** Follows `from` being renamed to `to` in a set of open folders. */
export const renameExpanded = (expanded: ReadonlySet<string>, from: string, to: string): ReadonlySet<string> =>
  new Set([...expanded].map((dir) => movedPath(dir, from, to)))

const pin = (files: OpenTab[], path: string) => files.map((tab) => (tab.path === path ? { ...tab, ephemeral: false } : tab))

export function readTabs(worktreeId: string): OpenTabs {
  const saved = readStored(KEY_PREFIX + worktreeId) as { files?: unknown; active?: unknown } | null
  if (!saved || !Array.isArray(saved.files)) return noTabs
  const files = saved.files
    .filter((tab): tab is { path: string; ephemeral?: unknown } => typeof tab?.path === 'string' && !!tab.path)
    .map((tab) => ({ path: tab.path, ephemeral: tab.ephemeral === true }))
  const active = files.some((tab) => tab.path === saved.active) ? (saved.active as string) : (files[0]?.path ?? null)
  return { files, active }
}

/** Saves the tabs, dropping the oldest inactive ones while they're over 32 KiB. */
export function writeTabs(worktreeId: string, tabs: OpenTabs): void {
  let files = tabs.files
  const size = () => new TextEncoder().encode(JSON.stringify({ files, active: tabs.active })).length
  while (size() > MAX_BYTES && files.length > 1) {
    const oldest = files.findIndex((tab) => tab.path !== tabs.active)
    files = files.filter((_, index) => index !== oldest)
  }
  writeStored(KEY_PREFIX + worktreeId, files.length ? { files, active: tabs.active } : null)
}

/** Closes every tab at or inside `path`, as closing each in turn would. */
export function closeTabsUnder(tabs: OpenTabs, path: string): OpenTabs {
  return tabs.files.reduce((next, tab) => (under(tab.path, path) ? closeTab(next, tab.path) : next), tabs)
}
