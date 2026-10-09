import { createSignal, For, Show } from 'solid-js'
import { Alert, Button, ContextMenu, Dialog, Fold, Icon, IconButton } from '@gouda/ui/kit.tsx'
import type { WorkflowSource } from '../../contract.ts'
import { LAYER } from '../layers.ts'
import { CodeView } from './CodeView.tsx'
import type { WorkflowEditor as Editor } from './model.ts'
import './editor.css'

/** A workflow file open for editing: its name, layer and path, Save and the file actions, the TOML, and what's wrong with it. */
export function WorkflowEditor(props: {
  editor: Editor
  onClose(): void
  /** The file was deleted, so the editor should go. */
  onDeleted(): void
  /** The file was copied to the other layer, and the copy should open. */
  onDuplicated(copy: WorkflowSource): void
  onError(error: unknown): void
}) {
  const editor = props.editor
  const layer = editor.ref.layer
  const other = layer === 'repo' ? 'user' : 'repo'
  // A save held back because the workflow has problems, waiting for Save anyway.
  const [held, setHeld] = createSignal(false)
  const [menu, setMenu] = createSignal<{ x: number; y: number } | null>(null)
  const [deleting, setDeleting] = createSignal(false)

  const run = async (work: () => Promise<void>) => {
    try {
      await work()
    } catch (error) {
      props.onError(error)
    }
  }
  const save = (anyway = false) =>
    run(async () => {
      setHeld((await editor.save(anyway)) === 'problems')
    })
  const overwrite = () =>
    run(async () => {
      await editor.overwrite()
    })
  const duplicate = () => run(async () => props.onDuplicated(await editor.duplicate()))
  const remove = () =>
    run(async () => {
      await editor.remove()
      setDeleting(false)
      props.onDeleted()
    })
  const openMenu = (event: MouseEvent) => {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    setMenu(menu() ? null : { x: rect.left, y: rect.bottom + 4 })
  }

  return (
    <div class="workflow-editor">
      <div class="workflow-editor-head">
        <Icon name="workflows" size={13} class="workflow-editor-icon" />
        <span class="workflow-editor-name">{editor.definition()?.name ?? editor.ref.file}</span>
        <span class="workflow-editor-layer" title={LAYER[layer].title}>{LAYER[layer].label}</span>
        <Show when={editor.source()}>{(source) => <span class="workflow-editor-path" title={source().path}>{source().path}</span>}</Show>
        <div class="workflow-editor-actions">
          <Button variant="filled" disabled={!editor.dirty() || editor.busy()} onClick={() => void save()}>Save</Button>
          <IconButton icon="ellipsis" title="More actions" disabled={!editor.source()} onClick={openMenu} />
          <IconButton icon="x" title="Close editor" onClick={() => props.onClose()} />
        </div>
        <Show when={menu()}>
          {(at) => (
            <ContextMenu
              x={at().x}
              y={at().y}
              onClose={() => setMenu(null)}
              items={[
                { label: LAYER[other].duplicateTo, icon: 'copy', onSelect: () => void duplicate() },
                'separator',
                { label: 'Delete…', icon: 'trash', danger: true, onSelect: () => setDeleting(true) },
              ]}
            />
          )}
        </Show>
      </div>
      <Show when={editor.loadError()}>{(message) => <div class="workflow-editor-alert"><Alert>{message()}</Alert></div>}</Show>
      <Show when={editor.changed()}>
        {(changed) => (
          <div class="workflow-editor-alert">
            <Show
              when={changed().current}
              fallback={<Alert tone="warn" title="The file is gone">It was deleted or moved since you opened it. Copy anything you need before closing the editor.</Alert>}
            >
              <Alert
                tone="warn"
                title="The file changed on disk"
                actions={
                  <>
                    <Button disabled={editor.busy()} onClick={() => editor.takeFile()}>Use the file</Button>
                    <Button variant="filled" disabled={editor.busy()} onClick={() => void overwrite()}>Save mine over it</Button>
                  </>
                }
              >
                It changed since you opened it, so your save didn't go through.
              </Alert>
            </Show>
          </div>
        )}
      </Show>
      <Show when={held()}>
        <div class="workflow-editor-alert">
          <Alert
            tone="warn"
            title="This workflow has problems"
            actions={
              <>
                <Button onClick={() => setHeld(false)}>Cancel</Button>
                <Button variant="filled" disabled={editor.busy()} onClick={() => void save(true)}>Save anyway</Button>
              </>
            }
          >
            It won't run until they're fixed. Save anyway?
          </Alert>
        </div>
      </Show>
      <div class="workflow-editor-body">
        <Show when={editor.source()}>
          <CodeView editor={editor} onError={props.onError} />
        </Show>
      </div>
      <div class="workflow-editor-problems">
        <Fold title="Problems" count={editor.problems().length}>
          <Show when={editor.problems().length} fallback={<p class="workflow-editor-clean">No problems.</p>}>
            <ul class="workflow-editor-problem-list" aria-label="Problems">
              <For each={editor.problems()}>{(problem) => <li>{problem}</li>}</For>
            </ul>
          </Show>
        </Fold>
      </div>
      <Show when={deleting()}>
        <Dialog
          title={`Delete ${editor.ref.file}.toml?`}
          onClose={() => setDeleting(false)}
          width={420}
          footer={
            <>
              <Button onClick={() => setDeleting(false)}>Cancel</Button>
              <Button variant="danger" disabled={editor.busy()} onClick={() => void remove()}>Delete</Button>
            </>
          }
        >
          <p class="workflow-editor-confirm">
            {layer === 'repo' ? 'The file is removed from this worktree. The deletion shows in Changes.' : 'The file is removed from this computer.'}
          </p>
        </Dialog>
      </Show>
    </div>
  )
}
