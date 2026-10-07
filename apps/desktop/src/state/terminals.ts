import type { Terminal } from '@gouda/plugin-terminal/contract.ts'
import type { App } from './app.tsx'

let pending: string | null = null

/** Opens a terminal in the worktree running `command`, and switches to it. */
export async function openTerminal(app: App, worktreeId: string, body: { command: string; title: string }): Promise<void> {
  try {
    const terminal = await app.api.post<Terminal>(`/v1/worktrees/${worktreeId}/terminals`, body)
    pending = terminal.id
    app.setUi({ tool: 'terminal', section: null })
  } catch (error) {
    app.fail(error)
  }
}

/** The terminal a caller just opened, once. */
export function takeOpenedTerminal(): string | null {
  const id = pending
  pending = null
  return id
}
