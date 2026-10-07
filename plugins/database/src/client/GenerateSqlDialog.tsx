import { createSignal, For, Show } from 'solid-js'
import { Alert, Button, Chip, Dialog, Field, Label, Picker } from '@gouda/ui/kit.tsx'
import { messageOf } from '@gouda/ui/errors.ts'
import { MAX_GENERATE_EXAMPLES, MAX_GENERATE_PROMPT, type DatabaseGenerate, type DatabaseSavedQuery } from '../contract.ts'
import { savedQueryLabel } from './api.ts'

/**
 * Describe a query, and Claude writes it from the schema, with the project's saved queries chosen as
 * examples. A generation can't be cancelled once sent, so the dialog stays until it lands or fails.
 */
export function GenerateSqlDialog(props: {
  queries: readonly DatabaseSavedQuery[]
  /** Generates and puts the SQL in the editor, throwing when either fails. */
  generate(request: DatabaseGenerate): Promise<void>
  onClose(): void
}) {
  const [prompt, setPrompt] = createSignal('')
  const [exampleIds, setExampleIds] = createSignal<string[]>([])
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const chosen = () => exampleIds().flatMap((id) => props.queries.filter((q) => q.id === id))
  const close = () => !busy() && props.onClose()

  const submit = async () => {
    if (busy() || !prompt().trim()) return
    setBusy(true)
    setError(null)
    try {
      const ids = chosen().map((q) => q.id)
      await props.generate({ prompt: prompt().trim(), ...(ids.length ? { queryIds: ids } : {}) })
      props.onClose()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  const focus = (el: HTMLTextAreaElement) => requestAnimationFrame(() => el.focus())

  return (
    <Dialog
      title="Generate SQL"
      onClose={close}
      width={520}
      footer={
        <>
          <Button disabled={busy()} onClick={close}>Cancel</Button>
          <Button variant="filled" disabled={busy() || !prompt().trim()} onClick={() => void submit()}>
            {busy() ? 'Generating…' : 'Generate'}
          </Button>
        </>
      }
    >
      <Field label="What should the query return?">
        <textarea
          ref={focus}
          class="g-input database-notes"
          aria-label="What should the query return?"
          rows={4}
          spellcheck={false}
          maxLength={MAX_GENERATE_PROMPT}
          placeholder="The 10 most recent orders, with each customer's email"
          value={prompt()}
          onInput={(e) => setPrompt(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return
            e.preventDefault()
            void submit()
          }}
        />
      </Field>
      <Show when={props.queries.length}>
        <div class="g-field" role="group" aria-label="Example queries">
          <Label>Example queries</Label>
          <div class="database-examples">
            <For each={chosen()}>
              {(query) => (
                <Chip title={query.notes || query.name} removeLabel={`Remove ${query.name}`} onRemove={() => setExampleIds((ids) => ids.filter((id) => id !== query.id))}>
                  {query.name}
                </Chip>
              )}
            </For>
            <Show when={chosen().length < MAX_GENERATE_EXAMPLES}>
              <Picker<DatabaseSavedQuery>
                label="Add example…"
                placeholder="Filter saved queries…"
                emptyText="No more saved queries."
                results={(query) =>
                  props.queries.filter((q) => !exampleIds().includes(q.id) && `${q.name}\n${q.notes}`.toLowerCase().includes(query.trim().toLowerCase()))}
                rowLabel={savedQueryLabel}
                onSelect={(query) => setExampleIds((ids) => [...ids, query.id])}
              />
            </Show>
          </div>
          <span class="g-field-hint">Claude sees these saved queries as examples of how you write SQL.</span>
        </div>
      </Show>
      <Show when={error()}>{(message) => <Alert>{message()}</Alert>}</Show>
    </Dialog>
  )
}
