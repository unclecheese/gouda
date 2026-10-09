import { createSignal, Show } from 'solid-js'
import { Alert, Button, Dialog, Field, Label, TextInput } from '@gouda/ui/kit.tsx'
import type { CreateWorkflowSource, WorkflowLayer, WorkflowSource } from '../contract.ts'
import type { WorkflowsApi } from './api.ts'
import { dialogSubmit } from './dialog-submit.ts'

const PLACES: Array<{ layer: WorkflowLayer; label: string; hint: string }> = [
  { layer: 'repo', label: 'This repo', hint: 'In .gouda/workflows, shared with everyone through git.' },
  { layer: 'user', label: 'My workflows', hint: 'In ~/.gouda/workflows, for you on this computer only.' },
]

/** "New workflow": where it goes and what it's called. It starts as a name and one step that asks Claude. */
export function NewWorkflowDialog(props: {
  api: Pick<WorkflowsApi, 'post'>
  worktreeId: string
  onCreated(source: WorkflowSource): void
  onClose(): void
}) {
  const [layer, setLayer] = createSignal<WorkflowLayer>('repo')
  const [name, setName] = createSignal('')
  const { busy, error, submit } = dialogSubmit(() => props.onClose())
  const ready = () => !busy() && name().trim() !== ''

  const create = async () => {
    if (!ready()) return
    await submit(async () => {
      const body: CreateWorkflowSource = { layer: layer(), name: name().trim() }
      props.onCreated(await props.api.post<WorkflowSource>(`/v1/worktrees/${encodeURIComponent(props.worktreeId)}/workflow-files`, body))
    })
  }

  return (
    <Dialog
      title="New workflow"
      onClose={() => !busy() && props.onClose()}
      width={440}
      footer={
        <>
          <Button disabled={busy()} onClick={props.onClose}>Cancel</Button>
          <Button variant="filled" disabled={!ready()} onClick={() => void create()}>{busy() ? 'Creating…' : 'Create'}</Button>
        </>
      }
    >
      <div class="workflows-start">
        <div class="g-field" role="radiogroup" aria-label="Where it goes">
          <Label>Where it goes</Label>
          {PLACES.map((place) => (
            <label class="g-check" title={place.hint}>
              <input type="radio" name="workflow-layer" checked={layer() === place.layer} onChange={() => setLayer(place.layer)} />
              {place.label}
            </label>
          ))}
          <span class="g-field-hint">{PLACES.find((place) => place.layer === layer())!.hint}</span>
        </div>
        <Field label="Name">
          <TextInput
            autofocus
            aria-label="Name"
            placeholder="Review a pull request"
            value={name()}
            onInput={(e) => setName(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return
              e.preventDefault()
              void create()
            }}
          />
        </Field>
      </div>
      <Show when={error()}>{(message) => <Alert>{message()}</Alert>}</Show>
    </Dialog>
  )
}
