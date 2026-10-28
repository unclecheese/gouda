import { createSignal, Show } from 'solid-js'
import { Alert, Button, ConfirmButton, Dialog, Field, TextInput } from '@gouda/ui/kit.tsx'
import type { PullView } from '../../contract.ts'
import { actionFailure } from '../pr/model.ts'
import type { ViewDraft } from './views.ts'

/** Names a view of the PR list and gives its GitHub search terms, or deletes it. Without `view`, makes a new one. */
export function ViewDialog(props: {
  view: PullView | null
  views: PullView[]
  save(next: ViewDraft[]): Promise<PullView[]>
  /** The view to show once saved, or '' for every pull request once the one shown is deleted. */
  onSaved(id: string): void
  onClose(): void
}) {
  const [name, setName] = createSignal(props.view?.name ?? '')
  const [query, setQuery] = createSignal(props.view?.query ?? '')
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  const run = async (next: ViewDraft[], shown: (saved: PullView[]) => string) => {
    setBusy(true)
    setError(null)
    try {
      props.onSaved(shown(await props.save(next)))
      props.onClose()
    } catch (failure) {
      setError(actionFailure(failure).text)
    } finally {
      setBusy(false)
    }
  }
  const submit = () => {
    if (!name().trim() || busy()) return
    const edited = { name: name(), query: query() }
    const editing = props.view
    if (editing) void run(props.views.map((view) => (view.id === editing.id ? { ...view, ...edited } : view)), () => editing.id)
    else void run([...props.views, edited], (saved) => saved.at(-1)!.id)
  }
  const onEnter = (event: KeyboardEvent) => {
    if (event.key !== 'Enter') return
    event.preventDefault()
    submit()
  }

  return (
    <Dialog
      title={props.view ? 'Edit view' : 'New view'}
      onClose={() => !busy() && props.onClose()}
      width={480}
      footer={
        <>
          <Show when={props.view}>
            {(view) => (
              <ConfirmButton variant="danger" confirmLabel="Delete view?" disabled={busy()} onConfirm={() => void run(props.views.filter((each) => each.id !== view().id), () => '')}>
                Delete
              </ConfirmButton>
            )}
          </Show>
          <span style={{ flex: 1 }} />
          <Button disabled={busy()} onClick={props.onClose}>Cancel</Button>
          <Button variant="filled" disabled={busy() || !name().trim()} onClick={submit}>{busy() ? 'Saving…' : 'Save'}</Button>
        </>
      }
    >
      <Field label="Name">
        <TextInput autofocus aria-label="Name" placeholder="Needs a review" value={name()} onInput={(e) => setName(e.currentTarget.value)} onKeyDown={onEnter} />
      </Field>
      <Field label="Search terms" hint={<>GitHub search terms, such as <code>no:assignee draft:false review:none</code> or <code>label:"Product PR"</code>. Leave it empty for every pull request.</>}>
        <TextInput aria-label="Search terms" placeholder="draft:false review:none" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} onKeyDown={onEnter} />
      </Field>
      <Show when={error()}>{(message) => <Alert>{message()}</Alert>}</Show>
    </Dialog>
  )
}
