import { createSignal, For, Show } from 'solid-js'
import { Alert, Button, Dialog, Field, Label, SegmentedControl, TextInput } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import { MAX_FOLDER, MAX_NAME, type ApiScope } from '../contract.ts'
import type { Draft } from './panel.ts'

export type SaveTarget = Pick<Draft, 'name' | 'folder' | 'scope'>

/** Names a request and says where it's kept: the project, under a folder, or this worktree. Saving a saved request here renames or moves it. */
export function SaveRequestDialog(props: { target: SaveTarget; folders: readonly string[]; save(target: SaveTarget): Promise<unknown>; onClose(): void }) {
  const [name, setName] = createSignal(props.target.name === 'New request' ? '' : props.target.name)
  const [folder, setFolder] = createSignal(props.target.folder)
  const [scope, setScope] = createSignal<ApiScope>(props.target.scope)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  const submit = async () => {
    if (busy() || !name().trim()) return
    setBusy(true)
    setError(null)
    try {
      await props.save({ name: name().trim(), folder: scope() === 'project' ? folder().trim().replace(/^\/+|\/+$/g, '') : '', scope: scope() })
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      title="Save request"
      onClose={() => !busy() && props.onClose()}
      width={440}
      footer={
        <>
          <Button disabled={busy()} onClick={props.onClose}>Cancel</Button>
          <Button variant="filled" disabled={busy() || !name().trim()} onClick={() => void submit()}>{busy() ? 'Saving…' : 'Save'}</Button>
        </>
      }
    >
      <Field label="Name">
        <TextInput
          autofocus
          aria-label="Name"
          maxLength={MAX_NAME}
          placeholder="List users"
          value={name()}
          onInput={(e) => setName(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return
            e.preventDefault()
            void submit()
          }}
        />
      </Field>
      <div class="g-field">
        <Label>Keep in</Label>
        <SegmentedControl<ApiScope> options={[{ value: 'project', label: 'the project' }, { value: 'worktree', label: 'this worktree' }]} value={scope()} onChange={setScope} />
        <span class="g-field-hint">{scope() === 'project' ? 'Every worktree of the project lists it.' : 'Only this worktree lists it, and it goes when the worktree is deleted.'}</span>
      </div>
      <Show when={scope() === 'project'}>
        <Field label="Folder" hint="Use / for subfolders. Leave it empty to keep it at the top.">
          <TextInput aria-label="Folder" list="api-folders" maxLength={MAX_FOLDER} placeholder="users/admin" value={folder()} onInput={(e) => setFolder(e.currentTarget.value)} />
          <datalist id="api-folders"><For each={props.folders}>{(f) => <option value={f} />}</For></datalist>
        </Field>
      </Show>
      <Show when={error()}>{(message) => <Alert>{message()}</Alert>}</Show>
    </Dialog>
  )
}
