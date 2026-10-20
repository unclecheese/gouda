import { createEffect, createMemo, createSignal, Match, on, onCleanup, Show, Switch } from 'solid-js'
import type { LocalFile } from '@gouda/plugin-editor/contract/editor.ts'
import { CodeEditor, type CodeViewState } from '@gouda/ui/code-editor/CodeEditor.tsx'
import { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { lineRange } from '@gouda/ui/code-editor/line-range.ts'
import { messageOf } from '@gouda/ui/errors.ts'
import { IconButton } from '@gouda/ui/kit.tsx'
import type { Peek, PeekControls, PeekTarget } from './peek.ts'

const MIN_WIDTH = 280
const KEY_STEP = 16
/** How long a copy says it copied. */
const COPIED_MS = 1500

/**
 * A read-only view of one local file beside the transcript, with the lines Claude pointed at
 * highlighted, an image fitted to the panel, or why it can't be shown. A file in `worktreeId` can be
 * opened in the Editor.
 */
export function FilePeek(props: {
  peek: Peek
  controls: PeekControls
  worktreeId: string
  /** The latest file Claude finished writing; the peek reloads when it's the one shown. */
  written: { path: string } | null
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
    props.controls.read(peek.target.path).then(
      (next) => current && setFile(next),
      (failure: unknown) => {
        if (!current) return
        setFile(null)
        setError(messageOf(failure))
      },
    )
  }))

  const [image, setImage] = createSignal<string | null>(null)
  createEffect(on(file, (shown) => {
    let current = true
    let url: string | null = null
    onCleanup(() => {
      current = false
      if (url) URL.revokeObjectURL(url)
    })
    if (!shown?.image) {
      setImage(null)
      return
    }
    props.controls.image(shown.path).then(
      (blob) => {
        if (!current) return
        url = URL.createObjectURL(blob)
        setImage(url)
      },
      (failure: unknown) => current && setError(messageOf(failure)),
    )
  }))

  createEffect(on(() => props.written, (written) => {
    if (written && [props.peek.target.path, file()?.path, file()?.realPath].includes(written.path)) props.controls.reload()
  }, { defer: true }))

  const path = () => file()?.path ?? props.peek.target.path
  const document = createMemo(() => {
    const shown = file()
    return shown && !shown.image && new CodeDocument(shown.realPath, { text: shown.text, path: shown.realPath, save: async () => {} })
  })

  // A reload keeps the target, so the range scrolls into view once per target and a reload keeps the reader's place.
  const target = createMemo(() => props.peek.target)
  const range = createMemo(() => {
    const { line, endLine } = target()
    return line ? lineRange(line, endLine) : []
  })
  // Opening a file, or stepping to one, puts the reader in it, so ⌘A and ⌘C take the whole file. A reload leaves focus where it is.
  let unfocused: PeekTarget | null = null
  createEffect(on(target, (next) => (unfocused = next)))
  createEffect(on(document, (shown) => {
    if (!shown || unfocused !== target()) return
    unfocused = null
    shown.focus()
  }))

  const [copied, setCopied] = createSignal<'contents' | 'path' | null>(null)
  let copiedTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(copiedTimer))
  const copy = (what: 'contents' | 'path', text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(what)
      clearTimeout(copiedTimer)
      copiedTimer = setTimeout(() => setCopied(null), COPIED_MS)
    }, () => {})
  }

  const editable = () => {
    const shown = file()
    return shown?.inWorktree === props.worktreeId ? shown.relativePath : undefined
  }

  const [dragged, setDragged] = createSignal<number | null>(null)
  const width = () => dragged() ?? props.controls.width()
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
      props.controls.setWidth(widthAt(released.clientX))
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
    props.controls.setWidth(Math.max(MIN_WIDTH, Math.round(shownWidth() + by)))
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
        <IconButton icon="chevron-left" title="Back" size={13} disabled={!props.peek.canGoBack} onClick={() => props.controls.back()} />
        <IconButton icon="chevron-right" title="Forward" size={13} disabled={!props.peek.canGoForward} onClick={() => props.controls.forward()} />
        <button type="button" class="file-peek-path" title={path()} aria-label="Copy path" onClick={() => copy('path', path())}>
          {copied() === 'path' ? 'Copied path' : path()}
        </button>
        <Show when={editable()}>
          {(relative) => <IconButton icon="editor" title="Open in editor" size={13} onClick={() => props.controls.openInEditor(relative(), target().line)} />}
        </Show>
        <IconButton icon="refresh" title="Reload" size={13} onClick={() => props.controls.reload()} />
        <IconButton icon="folder" title="Reveal in Finder" size={13} disabled={!file()} onClick={() => props.controls.reveal(file()!.realPath)} />
        <IconButton icon={copied() === 'contents' ? 'check' : 'copy'} title="Copy contents" size={13} disabled={!document()} onClick={() => copy('contents', file()!.text)} />
        <IconButton icon="x" title="Close" size={13} onClick={() => props.controls.close()} />
      </div>
      <Switch>
        <Match when={error()}>{(message) => <div class="file-peek-message">{message()}</div>}</Match>
        <Match when={image()}>
          {(url) => <div class="file-peek-image"><img src={url()} alt={path().slice(path().lastIndexOf('/') + 1)} onError={() => setError('Unable to show this image.')} /></div>}
        </Match>
        <Match when={document()}>{(shown) => <CodeEditor document={shown()} label={`Contents of ${path()}`} extensions={range()} readOnly viewState={viewStates} />}</Match>
      </Switch>
    </aside>
  )
}
