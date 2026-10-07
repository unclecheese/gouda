import { language, StreamLanguage } from '@codemirror/language'
import { EditorView } from '@codemirror/view'

// jsdom has no layout, and CodeMirror measures ranges while it draws. Importing this module gives
// ranges empty rects so the view can mount.
if (typeof Range !== 'undefined' && !Range.prototype.getClientRects) {
  const rects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList
  Range.prototype.getClientRects = rects
  Range.prototype.getBoundingClientRect = () => new DOMRect()
}

/** Drives a mounted `CodeEditor` through its CodeMirror view, as a test would through the DOM. */
export type CodeEditorDriver = {
  view: EditorView
  text(): string
  /** The grammar's name, e.g. `typescript`, once it has loaded; null for plain text. */
  language(): string | null
  /** Types at the cursor, or at `at`, as a user edit. */
  type(text: string, at?: number): void
  /** Replaces the whole text as a user edit. */
  setText(text: string): void
  select(anchor: number, head?: number): void
  selection(): { anchor: number; head: number }
  /** Presses ⌘ plus `key` in the editor (Ctrl where CodeMirror doesn't think it's on a Mac, as in jsdom). `save()` is `press('s')`. */
  press(key: string): void
  save(): void
  blur(): void
}

/**
 * Finds the code editor under `within` (or the one with that accessible name) and returns a driver
 * for it. Throws when there isn't one, so `await waitFor(() => codeEditor())` waits for it to mount.
 */
export function codeEditor(within: ParentNode = document, label?: string): CodeEditorDriver {
  const editors = [...within.querySelectorAll<HTMLElement>('.cm-editor')]
  const element = label ? editors.find((e) => e.querySelector('.cm-content')?.getAttribute('aria-label') === label) : editors[0]
  const view = element && EditorView.findFromDOM(element)
  if (!view) throw new Error(label ? `No code editor labelled ${label}` : 'No code editor')
  const mac = /Mac/.test(navigator.platform)
  const key = (key: string) => {
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true }))
  }
  return {
    view,
    text: () => view.state.sliceDoc(),
    language: () => view.state.facet(language)?.name ?? null,
    type(text, at) {
      const from = at ?? view.state.selection.main.head
      view.dispatch({ changes: { from, insert: text }, selection: { anchor: from + text.length }, userEvent: 'input.type' })
    },
    setText(text) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, userEvent: 'input' })
    },
    select(anchor, head = anchor) {
      view.dispatch({ selection: { anchor, head }, userEvent: 'select' })
    },
    selection: () => ({ anchor: view.state.selection.main.anchor, head: view.state.selection.main.head }),
    press: key,
    save: () => key('s'),
    blur() {
      view.contentDOM.dispatchEvent(new FocusEvent('blur'))
    },
  }
}

/** A grammar that throws as soon as it parses anything, for checking a document survives one. */
export const throwingGrammar = () =>
  StreamLanguage.define({
    name: 'throwing',
    token() {
      throw new Error('This grammar always fails.')
    },
  })
