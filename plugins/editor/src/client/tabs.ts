// A worktree's open tabs and the active one, kept in local storage so coming back to the worktree
// restores them.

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

const pin = (files: OpenTab[], path: string) => files.map((tab) => (tab.path === path ? { ...tab, ephemeral: false } : tab))

export function readTabs(worktreeId: string): OpenTabs {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY_PREFIX + worktreeId) ?? 'null') as { files?: unknown; active?: unknown } | null
    if (!saved || !Array.isArray(saved.files)) return noTabs
    const files = saved.files
      .filter((tab): tab is { path: string; ephemeral?: unknown } => typeof tab?.path === 'string' && !!tab.path)
      .map((tab) => ({ path: tab.path, ephemeral: tab.ephemeral === true }))
    const active = files.some((tab) => tab.path === saved.active) ? (saved.active as string) : (files[0]?.path ?? null)
    return { files, active }
  } catch {
    return noTabs
  }
}

/** Saves the tabs, dropping the oldest inactive ones while they're over 32 KiB. */
export function writeTabs(worktreeId: string, tabs: OpenTabs): void {
  let files = tabs.files
  let json = JSON.stringify({ files, active: tabs.active })
  while (new TextEncoder().encode(json).length > MAX_BYTES && files.length > 1) {
    const oldest = files.findIndex((tab) => tab.path !== tabs.active)
    files = files.filter((_, index) => index !== oldest)
    json = JSON.stringify({ files, active: tabs.active })
  }
  try {
    if (files.length) localStorage.setItem(KEY_PREFIX + worktreeId, json)
    else localStorage.removeItem(KEY_PREFIX + worktreeId)
  } catch {
    // Without storage, the tabs last as long as the app.
  }
}
