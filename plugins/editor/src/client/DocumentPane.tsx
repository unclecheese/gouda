import { EditorState, type Extension } from '@codemirror/state'
import { EditorView as CodeMirrorView } from '@codemirror/view'
import { Show, type JSX } from 'solid-js'
import { CodeEditor, type CodeViewStateStore } from '@gouda/ui/code-editor/CodeEditor.tsx'
import type { CodeDocument } from '@gouda/ui/code-editor/document.ts'
import { Alert, Button } from '@gouda/ui/kit.tsx'

const readOnly = [EditorState.readOnly.of(true), CodeMirrorView.editable.of(false)]

/**
 * One open file in the code editor, under a header with its path and save state, and `children` below that.
 * `unreadable` is why it couldn't be read from disk last time, and keeps it read-only.
 */
export function DocumentPane(props: { document: CodeDocument; unreadable: string | undefined; extensions: Extension; viewState: CodeViewStateStore; children?: JSX.Element }) {
  const doc = () => props.document
  return (
    <>
      <div class="editor-head">
        <span class="editor-path" title={doc().key}>{doc().key}</span>
        <Show when={doc().error()} fallback={
          <Show when={props.unreadable} fallback={<span class="editor-state">{doc().saving() ? 'Saving…' : doc().dirty() ? 'Edited' : ''}</span>}>
            {(reason) => <span class="editor-state" data-error="" role="status">Read-only: {reason()}</span>}
          </Show>
        }>
          {(error) => <span class="editor-state" data-error="" role="alert">Couldn't save: {error()}</span>}
        </Show>
      </div>
      <Show when={doc().held()}>
        <div class="editor-recovered">
          <Alert
            tone="warn"
            actions={<>
              <Button onClick={() => void doc().save().catch(() => {})}>Save</Button>
              <Button variant="quiet" onClick={() => doc().revert()}>Discard</Button>
            </>}
          >
            Unsaved changes from before Gouda closed. They aren't on disk until you save them.
          </Alert>
        </div>
      </Show>
      {props.children}
      <CodeEditor
        document={doc()}
        extensions={[props.extensions, props.unreadable ? readOnly : []]}
        label={`Contents of ${doc().key}`}
        viewState={props.viewState}
      />
    </>
  )
}
