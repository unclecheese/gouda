// The run each worktree's Workflows tool shows, kept for the app session. The tool unmounts whenever
// another tool or a section takes the main panel, so the choice lives here rather than in it.
const selections = new Map<string, string>()

export const rememberRun = (worktreeId: string, runId: string): void => {
  selections.set(worktreeId, runId)
}

export const rememberedRun = (worktreeId: string): string | undefined => selections.get(worktreeId)

/** Forgets every choice. Tests call it between cases. */
export const forgetRuns = (): void => selections.clear()
