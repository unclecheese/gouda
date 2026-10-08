import { RangeSetBuilder, type Extension } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view'

const marked = Decoration.line({ class: 'cm-line-range' })
const theme = EditorView.baseTheme({ '.cm-line-range': { backgroundColor: 'var(--accent-soft)' } })

/**
 * Marks lines `from` to `to` (1-based, clamped to the document) with `cm-line-range`. The first editor
 * to show them scrolls them into view, without moving the cursor or taking focus; later documents
 * given the same extension keep their own scroll position.
 */
export function lineRange(from: number, to = from): Extension {
  let revealed = false
  const span = (view: EditorView) => {
    const { doc } = view.state
    const clamp = (line: number) => Math.min(Math.max(1, Math.trunc(line)), doc.lines)
    const first = clamp(Math.min(from, to))
    return { first, last: clamp(Math.max(from, to)), at: doc.line(first).from }
  }
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet
      live = true
      constructor(view: EditorView) {
        this.decorations = this.build(view)
        if (revealed) return
        revealed = true
        const { at } = span(view)
        queueMicrotask(() => this.live && view.dispatch({ effects: EditorView.scrollIntoView(at, { y: 'center' }) }))
      }
      update(update: ViewUpdate) {
        if (update.docChanged) this.decorations = this.build(update.view)
      }
      destroy() {
        this.live = false
      }
      build(view: EditorView) {
        const { first, last } = span(view)
        const builder = new RangeSetBuilder<Decoration>()
        for (let line = first; line <= last; line++) {
          const { from } = view.state.doc.line(line)
          builder.add(from, from, marked)
        }
        return builder.finish()
      }
    },
    { decorations: (value) => value.decorations },
  )
  return [plugin, theme]
}
