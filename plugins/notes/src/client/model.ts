import { createEffect, createSignal, on, onCleanup, untrack } from 'solid-js'
import { SCRATCHPAD_SLUG, type Note, type NoteLocation, type NoteScope, type NotesChanged, type NoteSummary } from '../contract/notes.ts'
import type { NotesApi } from './api.ts'
import { noteDraft, type NoteDraft } from './drafts.ts'

export type Selected = { scope: NoteScope; slug: string; virtual?: boolean }

export type NotesModelOptions = {
  api: NotesApi
  worktreeId: string
  projectId: string
  onSaved(): void
}

export type NotesModel = ReturnType<typeof createNotesModel>

const BODY_SAVE_MS = 1500
const TITLE_SAVE_MS = 800
const SELECTION_KEY = 'gouda.notes.selection'

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const listPath = (location: NoteLocation): string =>
  location.scope === 'worktree' ? `/v1/worktrees/${location.worktreeId}/notes` : location.scope === 'project' ? `/v1/projects/${location.projectId}/notes` : '/v1/notes'

const notePath = (location: NoteLocation, slug: string) => `${listPath(location)}/${encodeURIComponent(slug)}`

/** Which note each worktree was on, for as long as the app stays open. */
const rememberedSelection = (worktreeId: string): Selected | null => {
  try {
    return (JSON.parse(sessionStorage.getItem(SELECTION_KEY) ?? '{}') as Record<string, Selected>)[worktreeId] ?? null
  } catch {
    return null
  }
}

/** Points the worktree's Notes tool at a note, for the next time it opens. */
export const rememberSelection = (worktreeId: string, selection: Selected) => {
  try {
    const all = JSON.parse(sessionStorage.getItem(SELECTION_KEY) ?? '{}') as Record<string, Selected>
    sessionStorage.setItem(SELECTION_KEY, JSON.stringify({ ...all, [worktreeId]: selection }))
  } catch {
    // Without storage the tool lands on the scratchpad each time.
  }
}

const [newNoteFor, setNewNoteFor] = createSignal<string | null>(null, { equals: false })

/** Starts an untitled note in the worktree's Notes tool, as its + does, once the tool has loaded. */
export const requestNewNote = (worktreeId: string) => setNewNoteFor(worktreeId)

function debounce(fn: () => void, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const schedule = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      fn()
    }, ms)
  }
  schedule.flush = () => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
    fn()
  }
  return schedule
}

type Document = { location: NoteLocation; scope: NoteScope; slug: string; virtual: boolean; draft: NoteDraft; release(): void }

/** Everything the Notes tool knows about one worktree's notes: the lists, the open note and its autosave. */
export function createNotesModel(options: NotesModelOptions) {
  const { api, worktreeId, projectId } = options
  let disposed = false
  let ticket = 0
  let document: Document | null = null
  let scratchCreate: Promise<void> | null = null
  let lastSave: Promise<unknown> | null = null
  let titleField: HTMLInputElement | undefined

  const [selected, setSelected] = createSignal<Selected | null>(null)
  const [body, setBody] = createSignal('')
  const [title, setTitle] = createSignal('')
  const [preview, setPreview] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal('')
  const [filter, setFilter] = createSignal('')
  const lists = {
    worktree: createSignal<NoteSummary[]>([]),
    project: createSignal<NoteSummary[]>([]),
    global: createSignal<NoteSummary[]>([]),
  }
  const notesIn = (scope: NoteScope) => lists[scope][0]()

  const locationFor = (scope: NoteScope): NoteLocation =>
    scope === 'worktree' ? { scope, worktreeId } : scope === 'project' ? { scope, projectId } : { scope }

  const refetch = async (scope: NoteScope) => {
    const notes = await api.get<NoteSummary[]>(listPath(locationFor(scope))).catch(() => [])
    if (!disposed) lists[scope][1](notes)
  }

  const matches = (note: NoteSummary) => {
    const needle = filter().trim().toLowerCase()
    return !needle || note.title.toLowerCase().includes(needle) || note.slug.toLowerCase().includes(needle)
  }
  const scratchpad = () => notesIn('worktree').find((n) => n.slug === SCRATCHPAD_SLUG)
  const shown = (scope: NoteScope) => notesIn(scope).filter((n) => (scope !== 'worktree' || n.slug !== SCRATCHPAD_SLUG) && matches(n))
  const isActive = (scope: NoteScope, slug: string) => selected()?.scope === scope && selected()?.slug === slug
  const selectedIncluded = () => {
    const sel = selected()
    return sel ? (notesIn(sel.scope).find((n) => n.slug === sel.slug)?.included ?? true) : true
  }

  const adopt = (next: Omit<Document, 'release'>) => {
    const release = next.draft.retain()
    document?.release()
    document = { ...next, release }
  }

  const live = (at: number) => !disposed && at === ticket

  async function save(notify = true) {
    const target = document
    if (!target) return
    if (target.virtual) return ensureScratchpad(notify)
    const at = ticket
    if (!disposed) setSaving(true)
    const pending = target.draft.save(api)
    const joined = pending === lastSave
    lastSave = pending
    const result = await pending
    if (!live(at)) return
    setSaving(false)
    setError(result.error)
    if (notify && !joined && result.sent && !result.error) options.onSaved()
  }

  async function saveTitle() {
    const at = ticket
    const scope = document?.scope
    await save(false)
    if (live(at) && scope) await refetch(scope)
  }

  const scheduleSave = debounce(() => void save(), BODY_SAVE_MS)
  const scheduleTitle = debounce(() => void saveTitle(), TITLE_SAVE_MS)

  function flush() {
    scheduleSave.flush()
    scheduleTitle.flush()
    document?.draft.flushRecovery()
  }

  /** The scratchpad file is written on the first keystroke, not when the row is offered. */
  function ensureScratchpad(notify = false): Promise<void> {
    if (scratchCreate) return scratchCreate
    const original = document
    if (!original?.virtual) return Promise.resolve()
    const at = ticket
    scratchCreate = (async () => {
      try {
        await api.post(listPath(original.location), { title: 'Scratchpad', scratchpad: true })
        if (live(at)) {
          adopt({ ...original, virtual: false })
          setSelected({ scope: original.scope, slug: original.slug })
          rememberSelection(worktreeId, { scope: original.scope, slug: original.slug })
          void refetch(original.scope)
        }
        const result = await original.draft.save(api)
        if (!live(at)) return
        setError(result.error)
        if (notify && result.sent && !result.error) options.onSaved()
      } catch (failure) {
        if (live(at)) setError(messageOf(failure))
        scratchCreate = null
      }
    })()
    return scratchCreate
  }

  function landScratchpad() {
    flush()
    ticket++
    setPreview(false)
    if (scratchpad()) return void open('worktree', SCRATCHPAD_SLUG)
    scratchCreate = null
    const location: NoteLocation = { scope: 'worktree', worktreeId }
    const draft = noteDraft(notePath(location, SCRATCHPAD_SLUG))
    adopt({ location, scope: 'worktree', slug: SCRATCHPAD_SLUG, virtual: true, draft })
    setSelected({ scope: 'worktree', slug: SCRATCHPAD_SLUG, virtual: true })
    setTitle(draft.title ?? 'Scratchpad')
    setBody(draft.body ?? '')
    setSaving(false)
    setError(draft.error)
  }

  async function open(scope: NoteScope, slug: string) {
    const location = locationFor(scope)
    if (disposed) return
    flush()
    const at = ++ticket
    try {
      const path = notePath(location, slug)
      const note = await api.get<Note>(path)
      if (!live(at)) return
      flush()
      const draft = noteDraft(path)
      adopt({ location, scope, slug, virtual: false, draft })
      setPreview(false)
      setSelected({ scope, slug })
      setBody(draft.body ?? note.body)
      setTitle(draft.title ?? note.title)
      setSaving(false)
      setError(draft.error)
      rememberSelection(worktreeId, { scope, slug })
    } catch (failure) {
      if (live(at)) setError(messageOf(failure))
    }
  }

  async function createIn(scope: NoteScope) {
    const location = locationFor(scope)
    if (disposed) return
    flush()
    const at = ++ticket
    try {
      const { slug } = await api.post<{ slug: string }>(listPath(location), { title: 'Untitled' })
      await refetch(scope)
      if (!live(at)) return
      await open(scope, slug)
      if (!disposed && isActive(scope, slug)) {
        titleField?.focus()
        titleField?.select()
      }
    } catch (failure) {
      if (live(at)) setError(messageOf(failure))
    }
  }

  async function remove(scope: NoteScope, slug: string) {
    const location = locationFor(scope)
    if (disposed) return
    flush()
    const at = ++ticket
    const path = notePath(location, slug)
    const draft = document?.scope === scope && document.slug === slug ? document.draft : noteDraft(path)
    try {
      await draft.run(() => api.del(path))
      draft.discard()
      await refetch(scope)
      if (live(at) && isActive(scope, slug)) landScratchpad()
    } catch (failure) {
      if (live(at)) setError(messageOf(failure))
    }
  }

  async function toggleIncluded(scope: NoteScope, slug: string, included: boolean) {
    const location = locationFor(scope)
    if (disposed) return
    const path = notePath(location, slug)
    const draft = document?.scope === scope && document.slug === slug ? document.draft : noteDraft(path)
    try {
      await draft.run(() => api.post(`${path}/included`, { included }))
      await refetch(scope)
    } catch (failure) {
      if (!disposed) setError(messageOf(failure))
    }
  }

  function onBodyInput(value: string) {
    setBody(value)
    document?.draft.edit('body', value)
    if (document?.virtual) void ensureScratchpad(true)
    else scheduleSave()
  }

  function onTitleInput(value: string) {
    setTitle(value)
    document?.draft.edit('title', value)
    if (document?.virtual) void ensureScratchpad()
    else scheduleTitle()
  }

  function switchView(next: 'edit' | 'preview') {
    flush()
    setPreview(next === 'preview')
  }

  let loaded = false
  const takeNewNote = () => {
    if (disposed || !loaded || untrack(newNoteFor) !== worktreeId) return false
    setNewNoteFor(null)
    void createIn('worktree')
    return true
  }
  createEffect(on(newNoteFor, () => void takeNewNote(), { defer: true }))

  void Promise.all([refetch('worktree'), refetch('project'), refetch('global')]).then(() => {
    if (disposed) return
    loaded = true
    if (takeNewNote()) return
    const remembered = rememberedSelection(worktreeId)
    if (remembered && notesIn(remembered.scope).some((n) => n.slug === remembered.slug)) void open(remembered.scope, remembered.slug)
    else landScratchpad()
  })

  const ours = (changed: NotesChanged) =>
    changed.scope === 'global' || (changed.scope === 'worktree' ? changed.worktreeId === worktreeId : changed.projectId === projectId)
  const offChanged = api.on('notes:changed', (changed: NotesChanged) => {
    if (ours(changed)) void refetch(changed.scope)
  })

  onCleanup(() => {
    offChanged()
    flush()
    disposed = true
    document?.release()
  })

  return {
    selected,
    body,
    title,
    preview,
    saving,
    error,
    filter,
    setFilter,
    matches,
    scratchpad,
    shown,
    isActive,
    selectedIncluded,
    toggleIncluded,
    titleRef: (element: HTMLInputElement) => (titleField = element),
    flush,
    switchView,
    landScratchpad,
    open,
    createIn,
    remove,
    onBodyInput,
    onTitleInput,
  }
}
