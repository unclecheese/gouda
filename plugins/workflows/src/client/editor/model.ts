import { batch, createSignal, type Accessor } from 'solid-js'
import { ApiError } from '@gouda/ui/errors.ts'
import type { WorkflowChanged, WorkflowCheck, WorkflowDef, WorkflowRef, WorkflowSource } from '../../contract.ts'
import { errorText, type WorkflowsApi } from '../api.ts'

export const refId = (ref: WorkflowRef): string => `${ref.layer}:${ref.file}`

/** How long the text has to rest before it's checked. */
export const CHECK_MS = 400

/** What a save came to: written, held back because the workflow has problems, or refused because the file changed. */
export type SaveOutcome = 'saved' | 'problems' | 'changed'

export type WorkflowEditor = {
  worktreeId: string
  ref: WorkflowRef
  /** The file as last read or saved. */
  source: Accessor<WorkflowSource | null>
  /** The definition the editor holds: the file's, then whatever text was last applied. */
  definition: Accessor<WorkflowDef | null>
  /** The TOML text being edited, applied or not. */
  text: Accessor<string>
  /** The text `definition` was read from. */
  applied: Accessor<string>
  /** What's wrong with the text, as the catalogue would say, once it has rested. */
  problems: Accessor<string[]>
  /** Why the file couldn't be loaded. */
  loadError: Accessor<string | null>
  /** Set when a save was refused because the file changed: what it holds now, or null when it's gone. */
  changed: Accessor<WorkflowChanged | null>
  busy: Accessor<boolean>
  /** Whether the text or the definition differs from the file. */
  dirty(): boolean
  /** Whether the text has edits that aren't applied. */
  unapplied(): boolean
  load(): Promise<void>
  edit(text: string): void
  /** Reads the text into the definition. False, keeping the text, when it doesn't parse. */
  apply(): Promise<boolean>
  /** Rewrites the text through the TOML writer. False when it doesn't parse. */
  format(): Promise<boolean>
  /** Drops unapplied text. */
  revert(): void
  /** Writes the text. A workflow with problems is held back unless `anyway`. */
  save(anyway?: boolean): Promise<SaveOutcome>
  /** After a refused save: takes the file as it is now, dropping the edits. */
  takeFile(): void
  /** After a refused save: writes the edits over the file as it is now. */
  overwrite(): Promise<SaveOutcome>
  remove(): Promise<void>
  /** Copies the file to the other layer, returning the copy. */
  duplicate(): Promise<WorkflowSource>
  dispose(): void
}

/** One workflow file open for editing: one definition, the text it's edited as, and what the file on disk holds. */
export function createWorkflowEditor(api: WorkflowsApi, worktreeId: string, ref: WorkflowRef): WorkflowEditor {
  const path = `/v1/worktrees/${encodeURIComponent(worktreeId)}/workflow-files/${ref.layer}/${encodeURIComponent(ref.file)}`
  const [source, setSource] = createSignal<WorkflowSource | null>(null)
  const [definition, setDefinition] = createSignal<WorkflowDef | null>(null)
  const [applied, setApplied] = createSignal('')
  const [text, setText] = createSignal('')
  const [problems, setProblems] = createSignal<string[]>([])
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [changed, setChanged] = createSignal<WorkflowChanged | null>(null)
  const [busy, setBusy] = createSignal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  let checks = 0

  const show = (next: WorkflowSource) =>
    batch(() => {
      setSource(next)
      setDefinition(next.definition)
      setApplied(next.text)
      setText(next.text)
      setProblems(next.problems)
      setChanged(null)
    })

  /** Checks the text as it is now. The problems shown follow the latest check to answer. */
  const checkNow = async (): Promise<{ text: string; check: WorkflowCheck }> => {
    clearTimeout(timer)
    const mine = ++checks
    const subject = text()
    const check = await api.post<WorkflowCheck>(`${path}/validate`, { text: subject })
    if (mine === checks) setProblems(check.problems)
    return { text: subject, check }
  }

  const busyWith = async <T>(work: () => Promise<T>): Promise<T> => {
    setBusy(true)
    try {
      return await work()
    } finally {
      setBusy(false)
    }
  }

  const edit = (next: string) => {
    if (next === text()) return
    setText(next)
    clearTimeout(timer)
    timer = setTimeout(() => void checkNow().catch(() => {}), CHECK_MS)
  }

  const save = (anyway = false) =>
    busyWith(async (): Promise<SaveOutcome> => {
      const base = source()
      if (!base) throw new Error('The workflow hasn’t loaded yet.')
      const { text: subject, check } = await checkNow()
      if (check.problems.length && !anyway) return 'problems'
      let saved: WorkflowSource
      try {
        saved = await api.put<WorkflowSource>(path, { baseHash: base.hash, text: subject })
      } catch (error) {
        if (error instanceof ApiError && error.code === 'workflow_changed') {
          setChanged({ current: (error.details as WorkflowChanged).current ?? null })
          return 'changed'
        }
        throw error
      }
      batch(() => {
        setSource(saved)
        setChanged(null)
        if (saved.definition) {
          setDefinition(saved.definition)
          setApplied(subject)
        }
      })
      return 'saved'
    })

  return {
    worktreeId,
    ref,
    source,
    definition,
    text,
    applied,
    problems,
    loadError,
    changed,
    busy,
    dirty: () => source() != null && (text() !== source()!.text || applied() !== source()!.text),
    unapplied: () => text() !== applied(),
    async load() {
      try {
        show(await api.get<WorkflowSource>(path))
        setLoadError(null)
      } catch (error) {
        setLoadError(errorText(error))
      }
    },
    edit,
    apply: () =>
      busyWith(async () => {
        const { text: subject, check } = await checkNow()
        if (!check.definition) return false
        batch(() => {
          setDefinition(check.definition)
          setApplied(subject)
        })
        return true
      }),
    format: () =>
      busyWith(async () => {
        const { check } = await checkNow()
        if (check.toml == null) return false
        edit(check.toml)
        return true
      }),
    revert: () => edit(applied()),
    save,
    takeFile() {
      const current = changed()?.current
      if (current) show(current)
    },
    async overwrite() {
      const current = changed()?.current
      if (!current) throw new Error('The file is gone, so there’s nothing to save over.')
      setSource(current)
      return save(true)
    },
    remove: () => busyWith(() => api.del(path)),
    duplicate: () => busyWith(() => api.post<WorkflowSource>(`${path}/duplicate`)),
    dispose() {
      clearTimeout(timer)
    },
  }
}

/**
 * The workflow each worktree's editor shows. An editor that's closed keeps its edits until the
 * workflow is opened again; one that's untouched reads the file afresh.
 */
export function createWorkflowEditors(api: WorkflowsApi) {
  const editors = new Map<string, WorkflowEditor>()
  const [shown, setShown] = createSignal<Record<string, WorkflowEditor | undefined>>({})
  const key = (worktreeId: string, ref: WorkflowRef) => `${worktreeId}/${refId(ref)}`
  return {
    /** The editor a worktree's Workflows tool shows, if any. */
    shown: (worktreeId: string): WorkflowEditor | undefined => shown()[worktreeId],
    open(worktreeId: string, ref: WorkflowRef): WorkflowEditor {
      let editor = editors.get(key(worktreeId, ref))
      if (!editor) editors.set(key(worktreeId, ref), (editor = createWorkflowEditor(api, worktreeId, ref)))
      if (!editor.dirty()) void editor.load()
      setShown({ ...shown(), [worktreeId]: editor })
      return editor
    },
    /** Puts the worktree's tool back on its runs. */
    close(worktreeId: string): void {
      setShown({ ...shown(), [worktreeId]: undefined })
    },
    /** Closes the editor and drops its edits, as when its file is deleted. */
    forget(editor: WorkflowEditor): void {
      editor.dispose()
      editors.delete(key(editor.worktreeId, editor.ref))
      if (shown()[editor.worktreeId] === editor) setShown({ ...shown(), [editor.worktreeId]: undefined })
    },
  }
}

export type WorkflowEditors = ReturnType<typeof createWorkflowEditors>
