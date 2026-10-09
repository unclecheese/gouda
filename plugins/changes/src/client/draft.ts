// The commit message being written in a worktree lives in local storage, so it outlives a remount
// and a restart. Without storage it lasts as long as the box.

const key = (worktreeId: string) => `gouda.changes.draft.${worktreeId}`

export function readDraft(worktreeId: string): string {
  try {
    return localStorage.getItem(key(worktreeId)) ?? ''
  } catch {
    return ''
  }
}

/** Keeps `text` as the worktree's draft; empty text forgets it. */
export function writeDraft(worktreeId: string, text: string): void {
  try {
    if (text) localStorage.setItem(key(worktreeId), text)
    else localStorage.removeItem(key(worktreeId))
  } catch {
    // Nothing to do: the draft lasts as long as the box.
  }
}
