import { createEffect, createSignal, on, onCleanup, untrack } from 'solid-js'
import { SCRATCHPAD_SLUG, type Note, type NotesChanged, type NoteSummary } from '../contract/notes.ts'
import type { NotesApi } from './api.ts'
import { noteDraft, type NoteDraft } from './drafts.ts'

export type Selected = { slug: string; virtual?: boolean }

export type NotesModelOptions = {
  api: NotesApi
  worktreeId: string
  onSaved(): void
  /** A note opened in the editor, whether picked, started or landed on. */
  onOpen?(): void
}

export type NotesModel = ReturnType<typeof createNotesModel>

const BODY_SAVE_MS = 1500
const TITLE_SAVE_MS = 800
const SELECTION_KEY = 'gouda.notes.selection'

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export const listPath = (worktreeId: string): string => `/v1/worktrees/${worktreeId}/notes`

const notePath = (worktreeId: string, slug: string) => `${listPath(worktreeId)}/${encodeURIComponent(slug)}`

/** Which note each worktree was on, for as long as the app stays open. */
const rememberedSelection = (worktreeId: string): Selected | null => {
  try {
    return (JSON.parse(sessionStorage.getItem(SELECTION_KEY) ?? '{}') as Record<string, Selected>)[worktreeId] ?? null
  } catch {
    return null
  }
}

/** Points the worktree's notes at a note, for the next time its Context tool opens. */
export const rememberSelection = (worktreeId: string, selection: Selected) => {
  try {
    const all = JSON.parse(sessionStorage.getItem(SELECTION_KEY) ?? '{}') as Record<string, Selected>
    sessionStorage.setItem(SELECTION_KEY, JSON.stringify({ ...all, [worktreeId]: selection }))
  } catch {
    // Without storage the tool lands on the scratchpad each time.
  }
}

const [newNoteFor, setNewNoteFor] = createSignal<string | null>(null, { equals: false })

/** Starts an untitled note in the worktree's Context tool, as its + does, once the tool has loaded. */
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

type Document = { slug: string; virtual: boolean; draft: NoteDraft; release(): void }

/** Everything the Context tool knows about one worktree's notes: the list, the open note and its autosave. */
export function createNotesModel(options: NotesModelOptions) {
  const { api, worktreeId } = options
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
  const [notes, setNotes] = createSignal<NoteSummary[]>([])

  const refetch = async () => {
    const next = await api.get<NoteSummary[]>(listPath(worktreeId)).catch(() => [])
    if (!disposed) setNotes(next)
  }

  const scratchpad = () => notes().find((n) => n.slug === SCRATCHPAD_SLUG)
  const shown = () => notes().filter((n) => n.slug !== SCRATCHPAD_SLUG)
  const isActive = (slug: string) => selected()?.slug === slug
  const selectedIncluded = () => {
    const sel = selected()
    return sel ? (notes().find((n) => n.slug === sel.slug)?.included ?? true) : true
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
    await save(false)
    if (live(at)) await refetch()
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
        await api.post(listPath(worktreeId), { title: 'Scratchpad', scratchpad: true })
        if (live(at)) {
          adopt({ ...original, virtual: false })
          setSelected({ slug: original.slug })
          rememberSelection(worktreeId, { slug: original.slug })
          void refetch()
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
    if (scratchpad()) return void open(SCRATCHPAD_SLUG)
    scratchCreate = null
    const draft = noteDraft(notePath(worktreeId, SCRATCHPAD_SLUG))
    adopt({ slug: SCRATCHPAD_SLUG, virtual: true, draft })
    setSelected({ slug: SCRATCHPAD_SLUG, virtual: true })
    options.onOpen?.()
    setTitle(draft.title ?? 'Scratchpad')
    setBody(draft.body ?? '')
    setSaving(false)
    setError(draft.error)
  }

  async function open(slug: string) {
    if (disposed) return
    flush()
    const at = ++ticket
    try {
      const path = notePath(worktreeId, slug)
      const note = await api.get<Note>(path)
      if (!live(at)) return
      flush()
      const draft = noteDraft(path)
      adopt({ slug, virtual: false, draft })
      setPreview(false)
      setSelected({ slug })
      setBody(draft.body ?? note.body)
      setTitle(draft.title ?? note.title)
      setSaving(false)
      setError(draft.error)
      rememberSelection(worktreeId, { slug })
      options.onOpen?.()
    } catch (failure) {
      if (live(at)) setError(messageOf(failure))
    }
  }

  async function create() {
    if (disposed) return
    flush()
    const at = ++ticket
    try {
      const { slug } = await api.post<{ slug: string }>(listPath(worktreeId), { title: 'Untitled' })
      await refetch()
      if (!live(at)) return
      await open(slug)
      if (!disposed && isActive(slug)) {
        titleField?.focus()
        titleField?.select()
      }
    } catch (failure) {
      if (live(at)) setError(messageOf(failure))
    }
  }

  async function remove(slug: string) {
    if (disposed) return
    flush()
    const at = ++ticket
    const path = notePath(worktreeId, slug)
    const draft = document?.slug === slug ? document.draft : noteDraft(path)
    try {
      await draft.run(() => api.del(path))
      draft.discard()
      await refetch()
      if (live(at) && isActive(slug)) landScratchpad()
    } catch (failure) {
      if (live(at)) setError(messageOf(failure))
    }
  }

  async function toggleIncluded(slug: string, included: boolean) {
    if (disposed) return
    const path = notePath(worktreeId, slug)
    const draft = document?.slug === slug ? document.draft : noteDraft(path)
    try {
      await draft.run(() => api.post(`${path}/included`, { included }))
      await refetch()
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
    void create()
    return true
  }
  createEffect(on(newNoteFor, () => void takeNewNote(), { defer: true }))

  void refetch().then(() => {
    if (disposed) return
    loaded = true
    if (takeNewNote()) return
    const remembered = rememberedSelection(worktreeId)
    if (remembered && notes().some((n) => n.slug === remembered.slug)) void open(remembered.slug)
    else landScratchpad()
  })

  const offChanged = api.on('notes:changed', (changed: NotesChanged) => {
    if (changed.worktreeId === worktreeId) void refetch()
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
    create,
    remove,
    onBodyInput,
    onTitleInput,
  }
}
