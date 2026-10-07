import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { createEffect, on, onCleanup, onMount } from 'solid-js'
import { hostExtensions, type CodeDocument } from './document.ts'
import './code-editor.css'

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
}) {
  let parent!: HTMLDivElement
  let view: EditorView | undefined
  const flush = (document: CodeDocument) => void document.flush().catch(() => {})
  const own = (): Extension => [EditorView.contentAttributes.of({ 'aria-label': props.label }), props.extensions ?? []]

  onMount(() => {
    view = new EditorView({ parent })
    createEffect(on(() => props.document, (document, previous) => {
      if (previous) {
        previous.detach(view!)
        flush(previous)
      }
      view!.setState(document.attach(view!))
      view!.dispatch({ effects: hostExtensions.reconfigure(own()) })
    }))
    createEffect(on(own, (extensions) => view!.dispatch({ effects: hostExtensions.reconfigure(extensions) }), { defer: true }))
  })
  onCleanup(() => {
    if (!view) return
    props.document.detach(view)
    flush(props.document)
    view.destroy()
  })

  return <div class="g-code-editor" ref={parent} />
}
