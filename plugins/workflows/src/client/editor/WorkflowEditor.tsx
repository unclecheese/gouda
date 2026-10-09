import { createEffect, createMemo, createSignal, For, on, Show } from 'solid-js'
import { same } from '@gouda/core/values.ts'
import { Alert, Badge, Button, ContextMenu, Dialog, Fold, Icon, IconButton, Tabs } from '@gouda/ui/kit.tsx'
import type { LoadedWorkflow, WorkflowCatalog, WorkflowSource, WorkflowValue } from '../../contract.ts'
import { LAYER } from '../layers.ts'
import { StartDialog } from '../StartDialog.tsx'
import { ClaudePanel, ReviseDialog } from './ClaudePanel.tsx'
import { CodeView } from './CodeView.tsx'
import type { WorkflowEditor as Editor } from './model.ts'
import { WorkflowPanes } from './Panes.tsx'
import { shownOnFields, unplaced } from './problems.ts'
import './editor.css'

/** ⌘Z undoes and ⇧⌘Z or ⌘Y redoes, Ctrl in place of ⌘ off the Mac. Null for any other key. */
function historyKey(event: KeyboardEvent): 'undo' | 'redo' | null {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return null
  const key = event.key.toLowerCase()
  if (key === 'z') return event.shiftKey ? 'redo' : 'undo'
  return key === 'y' && !event.shiftKey ? 'redo' : null
}

type View = 'outline' | 'graph' | 'code'

const VIEWS: { id: View; label: string }[] = [
  { id: 'outline', label: 'Outline' },
  { id: 'graph', label: 'Graph' },
  { id: 'code', label: 'Code' },
]

/** A workflow file open for editing: its name, layer and path, undo, Save, Run… and the file actions, its Outline, Graph and TOML, and what's wrong with it. */
export function WorkflowEditor(props: {
  editor: Editor
  /** The step kinds the service can run, which the Outline adds and edits. */
  kinds: WorkflowCatalog['kinds']
  /** The workflows the worktree can run, which steps that run another pick from. */
  workflows?: readonly LoadedWorkflow[]
  onClose(): void
  /** The file was deleted, so the editor should go. */
  onDeleted(): void
  /** The file was copied to the other layer, and the copy should open. */
  onDuplicated(copy: WorkflowSource): void
  /** Starts a run of the file as saved. A refusal is the start dialog's to show, so it throws. */
  start(workflow: LoadedWorkflow, inputs: Record<string, WorkflowValue>): Promise<void>
  onError(error: unknown): void
}) {
  const editor = props.editor
  const layer = editor.ref.layer
  const other = layer === 'repo' ? 'user' : 'repo'
  // A save held back because the workflow has problems, waiting for Save anyway.
  const [held, setHeld] = createSignal(false)
  const [menu, setMenu] = createSignal<{ x: number; y: number } | null>(null)
  const [deleting, setDeleting] = createSignal(false)
  // Run… with unsaved changes asks whether to save them first.
  const [askingToSave, setAskingToSave] = createSignal(false)
  const [starting, setStarting] = createSignal<LoadedWorkflow | null>(null)
  // A save waiting on the person to say the file's comments can go.
  const [losingComments, setLosingComments] = createSignal<(() => void) | null>(null)
  // Until a view is picked, a workflow that reads opens in the Outline and one that doesn't in the Code view.
  const [picked, setPicked] = createSignal<View | null>(null)
  const view = () => picked() ?? (editor.definition() ? 'outline' : 'code')
  // Text that isn't applied, such as Claude's answer opened to finish by hand, is the Code view's to show.
  createEffect(on(editor.unapplied, (unapplied) => unapplied && setPicked('code'), { defer: true }))
  const [revising, setRevising] = createSignal(false)
  // Problems with a place show on its field in the Outline and the Graph, and the rest in the Problems fold. The Code view's fold has them all.
  const onFields = createMemo(() => (view() === 'code' || editor.unapplied() ? [] : shownOnFields(editor.definition(), editor.placed())), [], { equals: same })
  const folded = () => unplaced(editor.problems(), onFields())

  const run = async (work: () => Promise<void>) => {
    try {
      await work()
    } catch (error) {
      props.onError(error)
    }
  }
  /** Goes ahead once the person has said the file's comments can go, if saving now would lose them. */
  const keepingComments = (then: () => void) => {
    if (!editor.dropsComments()) return then()
    setLosingComments(() => then)
  }
  const loseComments = () => {
    const then = losingComments()
    setLosingComments(null)
    editor.allowDroppingComments()
    then?.()
  }
  const save = (anyway = false) =>
    keepingComments(() => void run(async () => {
      setHeld((await editor.save(anyway)) === 'problems')
    }))
  const keepMine = () =>
    keepingComments(() => void run(async () => {
      setHeld((await editor.keepMine()) === 'problems')
    }))
  const discard = () =>
    run(async () => {
      setHeld(false)
      await editor.discard()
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

  /** The file as saved, which is what a run reads, or null when it can't be read or isn't written yet. */
  const saved = (): LoadedWorkflow | null => {
    const source = editor.source()
    return editor.written() && source?.definition ? { ...source.definition, id: source.id, layer: source.layer, file: source.file } : null
  }
  const runnable = () => !editor.busy() && (editor.dirty() || saved() != null)
  const startRun = () => (editor.dirty() ? setAskingToSave(true) : setStarting(saved()))
  const saveAndRun = () => {
    setAskingToSave(false)
    keepingComments(() => void run(async () => {
      const outcome = await editor.save()
      setHeld(outcome === 'problems')
      if (outcome === 'saved') setStarting(saved())
    }))
  }
  const runSaved = () => {
    setAskingToSave(false)
    setStarting(saved())
  }

  const onKeyDown = (event: KeyboardEvent) => {
    const action = historyKey(event)
    if (!action || event.defaultPrevented || (event.target as HTMLElement).closest('[role="dialog"]')) return
    event.preventDefault()
    if (action === 'undo') editor.undo()
    else editor.redo()
  }

  return (
    <div class="workflow-editor" onKeyDown={onKeyDown}>
      <div class="workflow-editor-head">
        <Icon name="workflows" size={13} class="workflow-editor-icon" />
        <span class="workflow-editor-name">{editor.definition()?.name ?? editor.ref.file}</span>
        <span class="workflow-editor-layer" title={LAYER[layer].title}>{LAYER[layer].label}</span>
        <Show when={editor.source()}>{(source) => <span class="workflow-editor-path" title={source().path}>{source().path}</span>}</Show>
        <Show when={editor.dirty()}>
          <Badge tone={editor.draftError() ? 'warn' : 'neutral'} title={editor.draftError() ? `The draft couldn’t be kept: ${editor.draftError()}` : 'Kept as a draft until you save or discard it.'}>
            Unsaved changes
          </Badge>
        </Show>
        <div class="workflow-editor-actions">
          <IconButton icon="undo" title="Undo" disabled={!editor.canUndo() || editor.busy()} onClick={() => editor.undo()} />
          <IconButton icon="redo" title="Redo" disabled={!editor.canRedo() || editor.busy()} onClick={() => editor.redo()} />
          <Button disabled={!editor.source() || editor.claude.current()?.state === 'asking'} onClick={() => setRevising(true)}>Revise with Claude…</Button>
          <Button disabled={!runnable()} onClick={startRun}>Run…</Button>
          <Button variant="filled" disabled={!editor.dirty() || editor.conflict() || editor.busy()} onClick={() => void save()}>Save</Button>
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
                { label: LAYER[other].duplicateTo, icon: 'copy', disabled: !editor.written(), onSelect: () => void duplicate() },
                { label: 'Discard draft', icon: 'undo', disabled: !editor.dirty(), onSelect: () => void discard() },
                'separator',
                { label: 'Delete…', icon: 'trash', danger: true, disabled: !editor.written(), onSelect: () => setDeleting(true) },
              ]}
            />
          )}
        </Show>
      </div>
      <Show when={editor.loadError()}>{(message) => <div class="workflow-editor-alert"><Alert>{message()}</Alert></div>}</Show>
      <Show when={editor.gone()}>
        <div class="workflow-editor-alert">
          <Alert tone="warn" title="The file is gone">It was deleted or moved since you opened it. Copy anything you need before closing the editor.</Alert>
        </div>
      </Show>
      <Show when={editor.conflict()}>
        <div class="workflow-editor-alert">
          <Alert
            tone="warn"
            title="The file changed on disk"
            actions={
              <>
                <Button disabled={editor.busy()} onClick={() => void discard()}>Keep theirs</Button>
                <Button variant="filled" disabled={editor.busy()} onClick={() => void keepMine()}>Keep mine</Button>
              </>
            }
          >
            It changed since your edits began. Keep theirs drops your draft. Keep mine adds your edits to it step by step and saves, keeping yours where you both changed a step.
          </Alert>
        </div>
      </Show>
      <Show when={losingComments()}>
        <div class="workflow-editor-alert">
          <Alert
            tone="warn"
            title="Saving drops the file’s comments"
            actions={
              <>
                <Button onClick={() => setLosingComments(null)}>Cancel</Button>
                <Button variant="filled" disabled={editor.busy()} onClick={loseComments}>Save without them</Button>
              </>
            }
          >
            Edits in the Outline write the workflow afresh, which leaves out TOML comments. To keep them, make your edits in the Code view instead.
          </Alert>
        </div>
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
      <ClaudePanel editor={editor} onError={props.onError} />
      <Tabs tabs={VIEWS} active={view()} onChange={setPicked} label="Views" />
      <div class="workflow-editor-body">
        <Show when={editor.source()}>
          <Show when={view() === 'code'} fallback={<WorkflowPanes editor={editor} view={view() === 'graph' ? 'graph' : 'outline'} kinds={props.kinds} workflows={props.workflows} placed={onFields()} onCode={() => setPicked('code')} onError={props.onError} />}>
            <CodeView editor={editor} onError={props.onError} />
          </Show>
        </Show>
      </div>
      <div class="workflow-editor-problems">
        <Fold title="Problems" count={folded().length}>
          <Show when={folded().length} fallback={<p class="workflow-editor-clean">{onFields().length ? 'Each problem shows on its field.' : 'No problems.'}</p>}>
            <ul class="workflow-editor-problem-list" aria-label="Problems">
              <For each={folded()}>{(problem) => <li>{problem}</li>}</For>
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
      <Show when={askingToSave()}>
        <Dialog
          title="Save before running?"
          onClose={() => setAskingToSave(false)}
          width={420}
          footer={
            <>
              <Button onClick={() => setAskingToSave(false)}>Cancel</Button>
              <Button disabled={saved() == null || editor.busy()} onClick={runSaved}>Run the saved version</Button>
              <Button variant="filled" disabled={editor.conflict() || editor.busy()} onClick={() => void saveAndRun()}>Save and run</Button>
            </>
          }
        >
          <p class="workflow-editor-confirm">A run reads the file, so it won't see your unsaved changes.</p>
        </Dialog>
      </Show>
      <Show when={revising()}>
        <ReviseDialog onRevise={(instruction) => editor.claude.ask(instruction, true)} onClose={() => setRevising(false)} />
      </Show>
      <Show when={starting()} keyed>
        {(workflow) => <StartDialog workflow={workflow} start={(inputs) => props.start(workflow, inputs)} onClose={() => setStarting(null)} />}
      </Show>
    </div>
  )
}
