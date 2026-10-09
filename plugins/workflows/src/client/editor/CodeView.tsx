import { Prec } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { createEffect, createSignal, on, Show } from 'solid-js'
import { CodeEditor } from '@gouda/ui/code-editor/CodeEditor.tsx'
import { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { Button } from '@gouda/ui/kit.tsx'
import { refId } from '../../contract.ts'
import type { WorkflowEditor } from './model.ts'

/**
 * The workflow's TOML in the code editor. The text is the editor model's, kept in step both ways:
 * typing edits it, and Format, Revert or a reload replace what's on screen.
 */
export function CodeView(props: { editor: WorkflowEditor; onError(error: unknown): void }) {
  const editor = props.editor
  // Its own save does nothing: the text goes to the model as it's typed, and Save writes the file.
  const document = new CodeDocument(refId(editor.ref), { text: editor.text(), path: `${editor.ref.file}.toml`, save: async () => {} })
  // The text on screen. Typing reaches the model mid-update, when the editor can't take a replace, and needs none.
  let shown = editor.text()
  const typed = (text: string) => {
    shown = text
    editor.edit(text)
  }
  createEffect(on(editor.text, (text) => {
    if (text === shown) return
    shown = text
    document.replace(text, { saved: true })
  }, { defer: true }))
  // Undo and redo are the editor model's, which every edit goes through, rather than CodeMirror's own.
  const history = Prec.highest([
    keymap.of([
      { key: 'Mod-z', preventDefault: true, run: () => (editor.undo(), true) },
      { key: 'Mod-Shift-z', preventDefault: true, run: () => (editor.redo(), true) },
      { key: 'Mod-y', preventDefault: true, run: () => (editor.redo(), true) },
    ]),
    EditorView.domEventHandlers({
      beforeinput(event) {
        if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return false
        event.preventDefault()
        if (event.inputType === 'historyUndo') editor.undo()
        else editor.redo()
        return true
      },
    }),
  ])
  const [note, setNote] = createSignal<string | null>(null)
  createEffect(on(editor.text, () => setNote(null), { defer: true }))

  const act = async (work: () => Promise<boolean>, refused: string) => {
    try {
      setNote((await work()) ? null : refused)
    } catch (error) {
      props.onError(error)
    }
  }

  return (
    <div class="workflow-code">
      <div class="workflow-code-bar">
        <Button variant="quiet" disabled={!editor.unapplied() || editor.busy()} onClick={() => void act(editor.apply, 'This TOML doesn’t parse, so nothing was applied.')}>Apply</Button>
        <Button variant="quiet" disabled={editor.busy()} onClick={() => void act(editor.format, 'This TOML doesn’t parse, so it can’t be formatted.')}>Format</Button>
        <Button variant="quiet" disabled={!editor.unapplied() || editor.busy()} onClick={editor.revert}>Revert</Button>
        <Show when={note()}>{(text) => <span class="workflow-code-note" role="status">{text()}</span>}</Show>
      </div>
      <CodeEditor document={document} label="Workflow TOML" extensions={history} onChange={typed} />
    </div>
  )
}
