import { EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { createEffect, on, onCleanup, onMount } from 'solid-js'
import { hostExtensions, type CodeDocument } from './document.ts'
import './code-editor.css'

/** Where the reader was in a document: the selection and the scroll position. */
export type CodeViewState = { anchor: number; head: number; scrollTop: number }

/** Keeps view states by document key, e.g. a `Map`. */
export type CodeViewStateStore = {
  get(key: string): CodeViewState | undefined
  set(key: string, state: CodeViewState): unknown
}

/**
 * A CodeMirror view onto one pooled document at a time. Switching `document` saves the one being
 * left and keeps its state for when it comes back; unmounting saves the one on screen.
 */
export function CodeEditor(props: {
  document: CodeDocument
  /** Extensions for this editor only, such as completions or a run keymap. They follow the editor across documents. */
  extensions?: Extension
  /** The accessible name of the text area. */
  label: string
  /** Shows the document without letting it be edited; it can still be selected and copied. */
  readOnly?: boolean
  /** Gets each document's view state when the editor leaves it, and puts it back, clamped to the text, when it returns. */
  viewState?: CodeViewStateStore
  /** Hears the text after every change to the document on screen, typed or not. */
  onChange?(text: string): void
}) {
  let parent!: HTMLDivElement
  let view: EditorView | undefined
  let shown: CodeDocument | undefined
  const own = (): Extension => [
    EditorView.contentAttributes.of({ 'aria-label': props.label }),
    props.readOnly ? EditorState.readOnly.of(true) : [],
    props.extensions ?? [],
    props.onChange ? EditorView.updateListener.of((update) => update.docChanged && props.onChange?.(update.state.sliceDoc())) : [],
  ]

  const leave = (view: EditorView, document: CodeDocument) => {
    const { anchor, head } = view.state.selection.main
    props.viewState?.set(document.key, { anchor, head, scrollTop: view.scrollDOM.scrollTop })
    document.detach(view)
    void document.flush().catch(() => {})
  }
  const restore = (view: EditorView, document: CodeDocument) => {
    const state = props.viewState?.get(document.key)
    if (!state) return
    const end = view.state.doc.length
    view.dispatch({ selection: { anchor: Math.min(state.anchor, end), head: Math.min(state.head, end) } })
    view.scrollDOM.scrollTop = state.scrollTop
  }

  onMount(() => {
    const mounted = (view = new EditorView({ parent }))
    createEffect(on(() => props.document, (document, previous) => {
      if (previous) leave(mounted, previous)
      mounted.setState(document.attach(mounted))
      mounted.dispatch({ effects: hostExtensions.reconfigure(own()) })
      restore(mounted, document)
      shown = document
    }))
    createEffect(on(own, (extensions) => mounted.dispatch({ effects: hostExtensions.reconfigure(extensions) }), { defer: true }))
  })
  onCleanup(() => {
    if (!view) return
    if (shown) leave(view, shown)
    view.destroy()
  })

  return <div class="g-code-editor" ref={parent} />
}
