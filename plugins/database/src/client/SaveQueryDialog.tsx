import { createSignal, Show } from 'solid-js'
import { Alert, Button, Dialog, Field, TextInput } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import { MAX_QUERY_NAME, MAX_QUERY_NOTES, type DatabaseSavedQuery, type DatabaseSaveQuery } from '../contract.ts'

/** Saves the editor's SQL under a name for the project. A name the project already has is overwritten, so the button says so. */
export function SaveQueryDialog(props: {
  sql: string
  /** Prefilled from the last loaded query, so load, tweak, Save updates it in place. */
  name: string
  existing: readonly DatabaseSavedQuery[]
  save(query: DatabaseSaveQuery): Promise<unknown>
  onClose(): void
}) {
  const [name, setName] = createSignal(props.name)
  const [notes, setNotes] = createSignal(props.existing.find((q) => q.name === props.name)?.notes ?? '')
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const overwrites = () => props.existing.some((q) => q.name === name().trim())

  const submit = async () => {
    if (busy() || !name().trim()) return
    setBusy(true)
    setError(null)
    try {
      await props.save({ name: name().trim(), notes: notes(), sql: props.sql })
      props.onClose()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      title="Save query"
      onClose={() => !busy() && props.onClose()}
      width={480}
      footer={
        <>
          <Button disabled={busy()} onClick={props.onClose}>Cancel</Button>
          <Button variant="filled" disabled={busy() || !name().trim()} onClick={() => void submit()}>
            {busy() ? 'Saving…' : overwrites() ? 'Overwrite' : 'Save'}
          </Button>
        </>
      }
    >
      <Field label="Name">
        <TextInput
          autofocus
          aria-label="Name"
          maxLength={MAX_QUERY_NAME}
          placeholder="Recent paid orders"
          value={name()}
          onInput={(e) => setName(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return
            e.preventDefault()
            void submit()
          }}
        />
      </Field>
      <Field label="Notes">
        <textarea
          class="g-input database-notes"
          aria-label="Notes"
          rows={3}
          spellcheck={false}
          maxLength={MAX_QUERY_NOTES}
          placeholder="What it answers, and anything surprising"
          value={notes()}
          onInput={(e) => setNotes(e.currentTarget.value)}
        />
      </Field>
      <pre class="database-save-sql">{props.sql}</pre>
      <Show when={error()}>{(message) => <Alert>{message()}</Alert>}</Show>
    </Dialog>
  )
}
