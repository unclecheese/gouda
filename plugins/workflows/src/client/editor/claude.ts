import { createSignal, type Accessor } from 'solid-js'
import { MAX_CLAUDE_INSTRUCTION, type WriteWithClaude, type WrittenByClaude } from '../../contract.ts'
import { errorText, type WorkflowsApi } from '../api.ts'
import type { Working } from './model.ts'

/** Whether an instruction for Claude is past what the service takes. */
export const instructionTooLong = (instruction: string): boolean => instruction.trim().length > MAX_CLAUDE_INSTRUCTION

/** A key handler that sends on ⌘⏎, or Ctrl+⏎ off the Mac, as the instruction boxes do. */
export const sendOnCommandEnter = (send: () => void) => (event: KeyboardEvent) => {
  if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
  event.preventDefault()
  send()
}

/** Claude at work on the open workflow: asked and waiting, answered, or unable to answer. `revising` is false for a workflow written afresh. */
export type ClaudeWriting =
  | { state: 'asking'; revising: boolean }
  | { state: 'answered'; revising: boolean; written: WrittenByClaude }
  | { state: 'failed'; revising: boolean; message: string }

export type ClaudeWriter = {
  current: Accessor<ClaudeWriting | null>
  /** Asks Claude to write a new workflow called `name` from a description, or with `revising`, to change the text being edited. */
  ask(instruction: string, revising: boolean, name?: string): void
  /** Takes Claude's workflow, text and definition, as one step of undo. A new workflow's file is written then. */
  apply(): Promise<void>
  /** Puts Claude's last answer in the text, unapplied, to finish by hand. */
  openInCode(): void
  /** Drops the answer, or stops waiting for one. */
  discard(): void
}

/**
 * Asks Claude about one workflow file, at `path`, and hands what it wrote to the editor through `change`,
 * then `applied` once an answer is taken.
 */
export function createClaudeWriter(
  api: Pick<WorkflowsApi, 'post'>,
  path: string,
  editor: { text: Accessor<string>; change(next: Partial<Working>): void; applied(): Promise<unknown> | undefined },
): ClaudeWriter {
  const [current, setCurrent] = createSignal<ClaudeWriting | null>(null)
  let asking: AbortController | null = null

  const settle = () => {
    asking?.abort()
    asking = null
    setCurrent(null)
  }
  const written = () => {
    const now = current()
    return now?.state === 'answered' ? now.written : null
  }

  return {
    current,
    ask(instruction, revising, name) {
      settle()
      const mine = (asking = new AbortController())
      setCurrent({ state: 'asking', revising })
      const body: WriteWithClaude = revising ? { instruction, toml: editor.text() } : { instruction, ...(name ? { name } : {}) }
      api.post<WrittenByClaude>(path, body, { signal: mine.signal }).then(
        (answer) => mine === asking && setCurrent({ state: 'answered', revising, written: answer }),
        (error) => mine === asking && setCurrent({ state: 'failed', revising, message: errorText(error) }),
      )
    },
    async apply() {
      const answer = written()
      if (!answer?.definition || answer.problems.length) return
      settle()
      editor.change({ text: answer.toml, applied: answer.toml, definition: answer.definition })
      await editor.applied()
    },
    openInCode() {
      const answer = written()
      if (!answer) return
      settle()
      editor.change({ text: answer.toml })
    },
    discard: settle,
  }
}
