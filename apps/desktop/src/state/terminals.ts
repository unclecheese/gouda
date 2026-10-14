import { createSignal } from 'solid-js'
import type { Terminal } from '@gouda/plugin-terminal/contract.ts'
import type { App } from './app.tsx'

const [opened, setOpened] = createSignal<{ id: string } | null>(null)

/** Opens a terminal in the worktree running `command`, and shows it in the terminal panel. */
export async function openTerminal(app: App, worktreeId: string, body: { command: string; title: string }): Promise<void> {
  try {
    const terminal = await app.api.post<Terminal>(`/v1/worktrees/${worktreeId}/terminals`, body)
    setOpened({ id: terminal.id })
    app.setUi({ terminalOpen: true, section: null })
  } catch (error) {
    app.fail(error)
  }
}

/** The terminal a caller last opened, for the panel to switch to. */
export const openedTerminal = (): string | null => opened()?.id ?? null
