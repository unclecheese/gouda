import { createSignal, onCleanup, Show } from 'solid-js'
import { XtermPane } from '@gouda/plugin-terminal/client/XtermPane.tsx'
import '@gouda/plugin-terminal/client/terminal.css'
import type { Terminal } from '@gouda/plugin-terminal/contract.ts'
import { EmptyState } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import type { EditorApi } from './api.ts'

/** The reader's `$EDITOR` on one file, in a terminal that lives as long as this component. */
export function EditorTerminal(props: { api: EditorApi; worktreeId: string; path: string; onExit(code: number): void }) {
  const [terminal, setTerminal] = createSignal<Terminal | null>(null)
  const [failure, setFailure] = createSignal<string | null>(null)
  let disposed = false
  const close = (opened: Terminal) => void props.api.del(`/v1/terminals/${opened.id}`).catch(() => {})

  props.api.post<Terminal>(`/v1/worktrees/${props.worktreeId}/editor/terminal`, { path: props.path }).then(
    (opened) => (disposed ? close(opened) : setTerminal(opened)),
    (error: unknown) => setFailure(messageOf(error)),
  )
  onCleanup(() => {
    disposed = true
    const opened = terminal()
    if (opened) close(opened)
  })

  return (
    <>
      <div class="editor-head">
        <span class="editor-path" title={props.path}>Editing {props.path}</span>
      </div>
      <Show
        when={failure()}
        fallback={
          <Show when={terminal()} keyed>
            {(opened) => <XtermPane url={props.api.socketUrl(`/v1/terminals/${opened.id}/stream`)} onExit={(code) => !disposed && props.onExit(code)} />}
          </Show>
        }
      >
        {(reason) => <EmptyState icon="alert" title="Can't open your editor" body={reason()} />}
      </Show>
    </>
  )
}
