export type DetailTab = 'info' | 'logs' | 'stats' | 'terminal'
export type DetailState = { tab: DetailTab; follow: boolean; query: string }

const BROWSE = 'browse'
const selections = new Map<string, string>()
const details = new Map<string, DetailState>()
const detailKey = (worktreeId: string | undefined, container: string) => `${worktreeId ?? BROWSE}\u0000${container}`

/** Remembered for the app session: each container's tab, Follow and find, per worktree or the section. */
export const detailState = (worktreeId: string | undefined, container: string): DetailState | undefined => details.get(detailKey(worktreeId, container))
export const rememberDetail = (worktreeId: string | undefined, container: string, state: DetailState): void => void details.set(detailKey(worktreeId, container), state)

export const selectedContainer = (worktreeId: string): string | undefined => selections.get(worktreeId)
export const rememberSelection = (worktreeId: string, container: string): void => void selections.set(worktreeId, container)

/** Drops what an archived or deleted worktree's Docker tool remembered. */
export function forgetWorktree(worktreeId: string): void {
  selections.delete(worktreeId)
  for (const key of details.keys()) if (key.startsWith(`${worktreeId}\u0000`)) details.delete(key)
}
