import { createMemo, createSignal, For, onCleanup, Show, type JSX } from 'solid-js'
import { messageOf } from './errors.ts'
import { Alert, Button, ConfirmButton, Dialog, Field, IconButton, TextInput } from './kit.tsx'

/** A saved view of a list: a name, and search terms that narrow the list to it. */
export type SavedView = { id: string; name: string; query: string }

/** A view as the dialog sends it: a new one has no id until it's saved. */
export type SavedViewDraft<V extends SavedView> = Omit<V, 'id'> & { id?: string }

export type SavedViewsApi = {
  get<T>(path: string): Promise<T>
  put<T>(path: string, body: unknown): Promise<T>
  on(channel: string, handler: (payload: any, channel: string) => void): () => void
}

/** What's kept in local storage under `key`, by place. */
export const remembered = <T,>(key: string): Record<string, T> => {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(key) ?? '{}') as Record<string, T>
  } catch {
    return {}
  }
}

/** The views each service path last answered with, by API client. */
const known = new WeakMap<SavedViewsApi, Map<string, SavedView[]>>()

export type SavedViews<V extends SavedView> = {
  /** Every view, as saving sends them. */
  all(): V[]
  /** The views this place offers. */
  list(): V[]
  current(): V | null
  /** The picked view's terms, '' for none, or null until the views have first loaded. */
  query(): string | null
  pick(id: string): void
  save(next: Array<SavedViewDraft<V>>): Promise<V[]>
}

/**
 * Saved views as the service keeps them at `path`, announcing changes on `channel`, and the one picked in each place,
 * remembered under `storageKey`. Once read they start from what was last read while they're read again. A view no
 * longer saved, or that the place doesn't offer, falls back to none.
 */
export function createSavedViews<V extends SavedView>(options: {
  api: SavedViewsApi
  path: string
  channel: string
  storageKey: string
  /** Where the pick is for, such as a project. */
  place(): string
  offers?(view: V): boolean
}): SavedViews<V> {
  const cache = known.get(options.api) ?? new Map<string, SavedView[]>()
  known.set(options.api, cache)
  const [views, setKnown] = createSignal<V[] | null>((cache.get(options.path) as V[] | undefined) ?? null)
  const setViews = (next: V[]) => {
    cache.set(options.path, next)
    setKnown(next)
  }
  options.api.get<V[]>(options.path).then(setViews, () => setViews(views() ?? []))
  onCleanup(options.api.on(options.channel, (next: V[]) => setViews(next)))

  const [picked, setPicked] = createSignal(remembered<string>(options.storageKey))
  const list = () => (views() ?? []).filter((view) => options.offers?.(view) ?? true)
  const current = () => list().find((view) => view.id === picked()[options.place()]) ?? null
  const pick = (id: string) => {
    const next = { ...picked(), [options.place()]: id }
    setPicked(next)
    globalThis.localStorage?.setItem(options.storageKey, JSON.stringify(next))
  }
  const save = async (next: Array<SavedViewDraft<V>>) => {
    const saved = await options.api.put<V[]>(options.path, next)
    setViews(saved)
    return saved
  }
  return {
    all: () => views() ?? [],
    list,
    current,
    query: createMemo(() => (views() == null ? null : current()?.query ?? '')),
    pick,
    save,
  }
}

/** A list's view picker, with `everything` for no view, beside Edit or delete view and New view. */
export function SavedViewPicker<V extends SavedView>(props: { views: SavedViews<V>; everything: string; onEdit(view: V): void; onNew(): void }) {
  return (
    <div class="g-views">
      <select class="g-input" aria-label="View" title={props.views.current()?.query || props.everything} onChange={(e) => props.views.pick(e.currentTarget.value)}>
        <option value="" selected={!props.views.current()}>{props.everything}</option>
        <For each={props.views.list()}>{(view) => <option value={view.id} selected={props.views.current()?.id === view.id}>{view.name}</option>}</For>
      </select>
      <IconButton icon="settings" title="Edit or delete view" disabled={!props.views.current()} onClick={() => props.onEdit(props.views.current()!)} />
      <IconButton icon="plus" title="New view" onClick={() => props.onNew()} />
    </div>
  )
}

/**
 * Names a view and gives its search terms, or deletes it. Without `view`, makes a new one, with `fresh`'s fields
 * besides. It saves every view, keeping the others as they are.
 */
export function SavedViewDialog<V extends SavedView>(props: {
  view: V | null
  views: SavedViews<V>
  fresh?: Partial<V>
  /** What the search terms take, under the box. */
  hint: JSX.Element
  namePlaceholder: string
  queryPlaceholder: string
  onClose(): void
}) {
  const [name, setName] = createSignal(props.view?.name ?? '')
  const [query, setQuery] = createSignal(props.view?.query ?? '')
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  const run = async (next: Array<SavedViewDraft<V>>, shown: (saved: V[]) => string) => {
    setBusy(true)
    setError(null)
    try {
      props.views.pick(shown(await props.views.save(next)))
      props.onClose()
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setBusy(false)
    }
  }
  const submit = () => {
    if (!name().trim() || busy()) return
    const edited = { name: name(), query: query() }
    const editing = props.view
    const all = props.views.all()
    if (editing) void run(all.map((view) => (view.id === editing.id ? { ...view, ...edited } : view)), () => editing.id)
    else void run([...all, { ...props.fresh, ...edited } as SavedViewDraft<V>], (saved) => saved.at(-1)!.id)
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
              <ConfirmButton variant="danger" confirmLabel="Delete view?" disabled={busy()} onConfirm={() => void run(props.views.all().filter((each) => each.id !== view().id), () => '')}>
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
        <TextInput autofocus aria-label="Name" placeholder={props.namePlaceholder} value={name()} onInput={(e) => setName(e.currentTarget.value)} onKeyDown={onEnter} />
      </Field>
      <Field label="Search terms" hint={props.hint}>
        <TextInput aria-label="Search terms" placeholder={props.queryPlaceholder} value={query()} onInput={(e) => setQuery(e.currentTarget.value)} onKeyDown={onEnter} />
      </Field>
      <Show when={error()}>{(message) => <Alert>{message()}</Alert>}</Show>
    </Dialog>
  )
}
