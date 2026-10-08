import { createEffect, createMemo, createSignal, Match, on, onCleanup, Show, Switch } from 'solid-js'
import type { LocalFile } from '@gouda/plugin-editor/contract/editor.ts'
import { CodeEditor, type CodeViewState } from '@gouda/ui/code-editor/CodeEditor.tsx'
import { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { lineRange } from '@gouda/ui/code-editor/line-range.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { IconButton } from '@gouda/ui/kit.tsx'
import type { Peek } from './peek.ts'

const MIN_WIDTH = 280
const KEY_STEP = 16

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
  onReload(): void
  onBack(): void
  onForward(): void
  onReveal(path: string): void
  /** The latest file Claude finished writing; the peek reloads when it's the one shown. */
  written: { path: string } | null
  /** The width in pixels, or null for the default. */
  width: number | null
  onResize(width: number): void
}) {
  let aside!: HTMLElement
  const [file, setFile] = createSignal<LocalFile | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const viewStates = new Map<string, CodeViewState>()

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

  createEffect(on(() => props.written, (written) => {
    if (written && [props.peek.target.path, file()?.path, file()?.realPath].includes(written.path)) props.onReload()
  }, { defer: true }))

  const path = () => file()?.path ?? props.peek.target.path
  const document = createMemo(() => {
    const shown = file()
    return shown && new CodeDocument(shown.realPath, { text: shown.text, path: shown.realPath, save: async () => {} })
  })

  // A reload keeps the target, so the range scrolls into view once per target and a reload keeps the reader's place.
  const target = createMemo(() => props.peek.target)
  const range = createMemo(() => {
    const { line, endLine } = target()
    return line ? lineRange(line, endLine) : []
  })
  const editable = () => {
    const shown = file()
    return shown?.inWorktree === props.worktreeId ? shown.relativePath : undefined
  }

  const [dragged, setDragged] = createSignal<number | null>(null)
  const width = () => dragged() ?? props.width
  const shownWidth = () => width() ?? aside.getBoundingClientRect().width
  let stopDrag: (() => void) | undefined
  onCleanup(() => stopDrag?.())
  const startDrag = (event: MouseEvent) => {
    event.preventDefault()
    const from = event.clientX
    const start = shownWidth()
    const widthAt = (x: number) => Math.max(MIN_WIDTH, Math.round(start + from - x))
    const move = (moved: MouseEvent) => setDragged(widthAt(moved.clientX))
    const up = (released: MouseEvent) => {
      stopDrag?.()
      props.onResize(widthAt(released.clientX))
    }
    stopDrag = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      setDragged(null)
      stopDrag = undefined
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }
  const onHandleKey = (event: KeyboardEvent) => {
    const by = event.key === 'ArrowLeft' ? KEY_STEP : event.key === 'ArrowRight' ? -KEY_STEP : 0
    if (!by) return
    event.preventDefault()
    props.onResize(Math.max(MIN_WIDTH, Math.round(shownWidth() + by)))
  }

  return (
    <aside class="file-peek" aria-label="File peek" ref={aside} style={width() ? { flex: `0 0 ${width()}px` } : undefined}>
      <div
        class="file-peek-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize file peek"
        aria-valuenow={width() ?? undefined}
        tabIndex={0}
        onMouseDown={startDrag}
        onKeyDown={onHandleKey}
      />
      <div class="file-peek-head">
        <IconButton icon="chevron-left" title="Back" size={13} disabled={!props.peek.canGoBack} onClick={() => props.onBack()} />
        <IconButton icon="chevron-right" title="Forward" size={13} disabled={!props.peek.canGoForward} onClick={() => props.onForward()} />
        <span class="file-peek-path" title={path()}>{path()}</span>
        <Show when={editable()}>
          {(relative) => <IconButton icon="editor" title="Open in editor" size={13} onClick={() => props.onOpenInEditor(relative(), target().line)} />}
        </Show>
        <IconButton icon="refresh" title="Reload" size={13} onClick={() => props.onReload()} />
        <IconButton icon="folder" title="Reveal in Finder" size={13} disabled={!file()} onClick={() => props.onReveal(file()!.realPath)} />
        <IconButton icon="copy" title="Copy path" size={13} onClick={() => void navigator.clipboard?.writeText(path()).catch(() => {})} />
        <IconButton icon="x" title="Close" size={13} onClick={() => props.onClose()} />
      </div>
      <Switch>
        <Match when={error()}>{(message) => <div class="file-peek-message">{message()}</div>}</Match>
        <Match when={document()}>{(shown) => <CodeEditor document={shown()} label={`Contents of ${path()}`} extensions={range()} readOnly viewState={viewStates} />}</Match>
      </Switch>
    </aside>
  )
}
