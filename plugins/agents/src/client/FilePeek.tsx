import { createEffect, createMemo, createSignal, Match, on, onCleanup, Show, Switch } from 'solid-js'
import type { LocalFile } from '@gouda/plugin-editor/contract/editor.ts'
import { CodeEditor } from '@gouda/ui/code-editor/CodeEditor.tsx'
import { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { lineRange } from '@gouda/ui/code-editor/line-range.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { IconButton } from '@gouda/ui/kit.tsx'
import type { Peek } from './peek.ts'

/**
 * A read-only view of one local file beside the transcript, with the lines Claude pointed at
 * highlighted, or why it can't be shown. A file in `worktreeId` can be opened in the Editor.
 */
export function FilePeek(props: {
  peek: Peek
  worktreeId: string
  read(path: string): Promise<LocalFile>
  onOpenInEditor(path: string, line?: number): void
  onClose(): void
}) {
  const [file, setFile] = createSignal<LocalFile | null>(null)
  const [error, setError] = createSignal<string | null>(null)

  createEffect(on(() => props.peek, (peek, previous) => {
    let current = true
    onCleanup(() => (current = false))
    if (peek.target.path !== previous?.target.path) setFile(null)
    setError(null)
    props.read(peek.target.path).then(
      (next) => current && setFile(next),
      (failure: unknown) => {
        if (!current) return
        setFile(null)
        setError(messageOf(failure))
      },
    )
  }))

  const path = () => file()?.path ?? props.peek.target.path
  const document = createMemo(() => {
    const shown = file()
    return shown && new CodeDocument(shown.realPath, { text: shown.text, path: shown.realPath, save: async () => {} })
  })

  const range = () => {
    const { line, endLine } = props.peek.target
    return line ? lineRange(line, endLine) : []
  }
  const editable = () => {
    const shown = file()
    return shown?.inWorktree === props.worktreeId ? shown.relativePath : undefined
  }

  return (
    <aside class="file-peek" aria-label="File peek">
      <div class="file-peek-head">
        <span class="file-peek-path" title={path()}>{path()}</span>
        <IconButton icon="copy" title="Copy path" size={13} onClick={() => void navigator.clipboard?.writeText(path()).catch(() => {})} />
        <Show when={editable()}>
          {(relative) => <IconButton icon="editor" title="Open in editor" size={13} onClick={() => props.onOpenInEditor(relative(), props.peek.target.line)} />}
        </Show>
        <IconButton icon="x" title="Close" size={13} onClick={() => props.onClose()} />
      </div>
      <Switch>
        <Match when={error()}>{(message) => <div class="file-peek-message">{message()}</div>}</Match>
        <Match when={document()}>{(shown) => <CodeEditor document={shown()} label={`Contents of ${path()}`} extensions={range()} readOnly />}</Match>
      </Switch>
    </aside>
  )
}
