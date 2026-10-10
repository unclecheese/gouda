import { batch, createSignal, type Accessor, type Setter } from 'solid-js'
import { ApiError } from '@gouda/ui/errors.ts'
import { refId, type CreateWorkflowSource, type SaveWorkflowDraft, type WorkflowChanged, type WorkflowCheck, type WorkflowDef, type WorkflowRef, type WorkflowSource, type WorkflowTriggers, type WorkflowTriggerState } from '../../contract.ts'
import { mergeWorkflow } from '../../merge.ts'
import { hasTomlComments, writeWorkflowToml } from '../../toml.ts'
import { errorText, type WorkflowsApi } from '../api.ts'
import { createClaudeWriter, type ClaudeWriter } from './claude.ts'
import { createDraftKeeper } from './draft.ts'
import type { Selection } from './edits.ts'
import type { PlacedProblem } from './problems.ts'

/** How long the text has to rest before it's checked. */
export const CHECK_MS = 400

/** How many steps Undo goes back. */
export const UNDO_DEPTH = 60

/** How close together edits of the same kind, such as typing, have to come to undo as one. */
export const FOLD_MS = 600

/** What a save came to: written, held back because the workflow has problems, or refused because the file changed. */
export type SaveOutcome = 'saved' | 'problems' | 'changed'

/** What the editor holds: the TOML being edited, the text last applied, and the definition read from that. */
export type Working = { text: string; applied: string; definition: WorkflowDef | null }

/** The version of the file the edits began from. */
type Base = { hash: string; definition: WorkflowDef | null }

export type WorkflowEditor = {
  worktreeId: string
  ref: WorkflowRef
  /** The file as last read or saved, or as a refused save found it. */
  source: Accessor<WorkflowSource | null>
  /** Whether the file is on disk. A new workflow Claude drafts isn't, until its draft is applied or saved. */
  written: Accessor<boolean>
  /** The definition the editor holds: the file's, then whatever text was last applied. */
  definition: Accessor<WorkflowDef | null>
  /** The TOML text being edited, applied or not. */
  text: Accessor<string>
  /** The text `definition` was read from. */
  applied: Accessor<string>
  /** What's wrong with the text, as the catalogue would say, once it has rested. */
  problems: Accessor<string[]>
  /** Those of `problems` the checks placed on a step's field, an input, output or trigger. */
  placed: Accessor<PlacedProblem[]>
  /** Why the file couldn't be loaded. */
  loadError: Accessor<string | null>
  /** Why the draft couldn't be kept, until it next is. */
  draftError: Accessor<string | null>
  /** Whether the file changed on disk since the edits began, so Keep mine or Keep theirs has to settle it. */
  conflict(): boolean
  /** Whether a save found the file gone. */
  gone: Accessor<boolean>
  busy: Accessor<boolean>
  /** Whether the text or the definition differs from the file. */
  dirty(): boolean
  /** Whether the text has edits that aren't applied. */
  unapplied(): boolean
  canUndo(): boolean
  canRedo(): boolean
  undo(): void
  redo(): void
  /**
   * Every edit goes through here, and is one step of undo. One with the same `fold` as the edit before,
   * within `FOLD_MS` of it, joins that step instead, so a burst of typing undoes at once.
   */
  change(next: Partial<Working>, fold?: string): void
  /** A visual edit: the definition, with the text written afresh from it. Throws when TOML can't hold it. */
  editDefinition(next: WorkflowDef, fold?: string): void
  /** What the Outline has selected, which the inspector shows. */
  selection: Accessor<Selection>
  select(selection: Selection): void
  /**
   * Whether saving now would lose the file's comments, and nobody has yet said that's fine for this file:
   * to the Outline's edits, or to Keep mine, which writes the file afresh.
   */
  dropsComments(): boolean
  /** Lets this file's saves lose its comments without asking again, for as long as its draft lasts. */
  allowDroppingComments(): void
  /** Reads the file, and restores its draft if it has one. */
  load(): Promise<void>
  /** Typing in the TOML. */
  edit(text: string): void
  /** Reads the text into the definition. False, keeping the text, when it doesn't parse. */
  apply(): Promise<boolean>
  /** Rewrites the text through the TOML writer. False when it doesn't parse. */
  format(): Promise<boolean>
  /** Drops unapplied text. */
  revert(): void
  /** Writes the text. A workflow with problems is held back unless `anyway`. */
  save(anyway?: boolean): Promise<SaveOutcome>
  /** Takes the file as it is now and drops the draft: Discard draft, and Keep theirs when the file changed. */
  discard(): Promise<void>
  /** After the file changed: folds the edits onto it by step, mine winning a step both changed, then saves. */
  keepMine(): Promise<SaveOutcome>
  /** Keeps the draft now rather than once the edits rest. */
  flush(): Promise<void>
  remove(): Promise<void>
  /** Copies the file to the other layer, returning the copy. */
  duplicate(): Promise<WorkflowSource>
  /** Claude writing or revising the workflow, for the editor to apply. */
  claude: ClaudeWriter
  /** Where each of the file's schedules stands in the project, as the triggers listing has it. */
  schedules(): Promise<WorkflowTriggerState[]>
  dispose(): void
}

const fromSource = (source: WorkflowSource): Working => ({ text: source.text, applied: source.text, definition: source.definition })

/**
 * One workflow file open for editing: what's being edited, its undo history and draft, and what the file
 * on disk holds. With `unwritten`, the file a new workflow would be, which its first save writes.
 */
export function createWorkflowEditor(api: WorkflowsApi, worktreeId: string, ref: WorkflowRef, unwritten?: WorkflowSource): WorkflowEditor {
  const files = `/v1/worktrees/${encodeURIComponent(worktreeId)}/workflow-files`
  const path = `${files}/${ref.layer}/${encodeURIComponent(ref.file)}`
  const [source, setSource] = createSignal<WorkflowSource | null>(null)
  const [base, setBase] = createSignal<Base | null>(null)
  const [working, setWorking] = createSignal<Working>({ text: '', applied: '', definition: null })
  const [past, setPast] = createSignal<Working[]>([])
  const [future, setFuture] = createSignal<Working[]>([])
  const [problems, setProblems] = createSignal<string[]>([])
  const [placed, setPlaced] = createSignal<PlacedProblem[]>([])
  const report = (checked: { problems: string[]; placed?: PlacedProblem[] }) =>
    batch(() => {
      setProblems(checked.problems)
      setPlaced(checked.placed ?? [])
    })
  const [loadError, setLoadError] = createSignal<string | null>(null)
  const [gone, setGone] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [written, setWritten] = createSignal(unwritten == null)
  const [selection, setSelection] = createSignal<Selection>({ kind: 'settings' })
  const [commentsAllowed, setCommentsAllowed] = createSignal(false)
  let checkTimer: ReturnType<typeof setTimeout> | undefined
  let checks = 0
  let folding: { key: string; at: number } | null = null

  const text = () => working().text
  const applied = () => working().applied
  const dirty = () => {
    const file = source()
    return file != null && (text() !== file.text || applied() !== file.text)
  }
  const conflict = () => {
    const file = source()
    const from = base()
    return file != null && from != null && file.hash !== from.hash
  }

  /** Checks the text as it is now. The problems shown follow the latest check to answer. */
  const checkNow = async (): Promise<{ text: string; check: WorkflowCheck }> => {
    clearTimeout(checkTimer)
    const mine = ++checks
    const subject = text()
    const check = await api.post<WorkflowCheck>(`${path}/validate`, { text: subject })
    if (mine === checks) report(check)
    return { text: subject, check }
  }

  const drafts = createDraftKeeper(api, `${path}/draft`, (): SaveWorkflowDraft | null => {
    const from = base()
    if (!from || !written() || !dirty()) return null
    return { baseHash: from.hash, base: from.definition, ...working(), ...(commentsAllowed() ? { commentsAllowed: true } : {}) }
  })

  /** After the working copy or its base moves: the text is checked, and the draft kept, once each has rested. */
  const scheduleCheckAndDraft = (textChanged: boolean) => {
    if (textChanged) {
      clearTimeout(checkTimer)
      checkTimer = setTimeout(() => void checkNow().catch(() => {}), CHECK_MS)
    }
    drafts.later()
  }

  const change = (next: Partial<Working>, fold?: string) => {
    const current = working()
    const after = { ...current, ...next }
    if (after.text === current.text && after.applied === current.applied && after.definition === current.definition) return
    const now = Date.now()
    const folds = fold != null && folding?.key === fold && now - folding.at < FOLD_MS
    batch(() => {
      if (!folds) setPast([...past(), current].slice(-UNDO_DEPTH))
      setFuture([])
      setWorking(after)
    })
    folding = fold == null ? null : { key: fold, at: now }
    scheduleCheckAndDraft(after.text !== current.text)
  }

  /** Undo or redo: steps to the last entry of `from`, leaving the present on the end of `to`. */
  const travel = (from: Accessor<Working[]>, setFrom: Setter<Working[]>, setTo: Setter<Working[]>) => {
    const target = from().at(-1)
    if (!target) return
    const current = working()
    batch(() => {
      setFrom(from().slice(0, -1))
      setTo((list) => [...list, current])
      setWorking(target)
    })
    folding = null
    scheduleCheckAndDraft(target.text !== current.text)
  }

  /** The file as read, with nothing edited and no history. */
  const show = (file: WorkflowSource) =>
    batch(() => {
      setSource(file)
      setBase({ hash: file.hash, definition: file.definition })
      setWorking(fromSource(file))
      setPast([])
      setFuture([])
      report(file)
      setGone(false)
    })

  const busyWith = async <T>(work: () => Promise<T>): Promise<T> => {
    setBusy(true)
    try {
      return await work()
    } finally {
      setBusy(false)
    }
  }

  const save = (anyway = false) =>
    busyWith(async (): Promise<SaveOutcome> => {
      const from = base()
      if (!from) throw new Error('The workflow hasn’t loaded yet.')
      const { text: subject, check } = await checkNow()
      if (check.problems.length && !anyway) return 'problems'
      // A draft written while the file is, after the service drops the old one, would outlive the save.
      await drafts.settle()
      let saved: WorkflowSource
      try {
        saved = written()
          ? await api.put<WorkflowSource>(path, { baseHash: from.hash, text: subject })
          : await api.post<WorkflowSource>(files, { layer: ref.layer, name: unwritten!.definition?.name ?? ref.file, text: subject } satisfies CreateWorkflowSource)
      } catch (error) {
        void drafts.flush()
        if (error instanceof ApiError && error.code === 'workflow_changed') {
          const current = (error.details as WorkflowChanged).current ?? null
          if (current) setSource(current)
          else setGone(true)
          return 'changed'
        }
        throw error
      }
      // The service drops the draft with the write.
      drafts.dropped()
      batch(() => {
        setWritten(true)
        setSource(saved)
        setBase({ hash: saved.hash, definition: saved.definition })
        setGone(false)
        if (saved.definition) setWorking({ ...working(), definition: saved.definition, applied: subject })
      })
      if (dirty()) scheduleCheckAndDraft(false)
      return 'saved'
    })

  const claude = createClaudeWriter(api, `${path}/claude`, { text, change, applied: () => (written() ? undefined : save()) })

  return {
    worktreeId,
    ref,
    source,
    written,
    definition: () => working().definition,
    text,
    applied,
    problems,
    placed,
    loadError,
    draftError: drafts.error,
    conflict,
    gone,
    busy,
    dirty,
    unapplied: () => text() !== applied(),
    canUndo: () => past().length > 0,
    canRedo: () => future().length > 0,
    undo: () => travel(past, setPast, setFuture),
    redo: () => travel(future, setFuture, setPast),
    change,
    editDefinition(next, fold) {
      const written = writeWorkflowToml(next)
      change({ definition: next, text: written, applied: written }, fold)
    },
    selection,
    select: setSelection,
    dropsComments: () => {
      const file = source()
      const definition = working().definition
      if (commentsAllowed() || !file || !hasTomlComments(file.text)) return false
      if (conflict()) return true
      if (!definition || hasTomlComments(text())) return false
      // Text the Outline wrote. Comments taken out in the Code view were taken out on purpose.
      return text() === applied() && text() === writeWorkflowToml(definition)
    },
    allowDroppingComments() {
      setCommentsAllowed(true)
      void drafts.flush()
    },
    async load() {
      if (!written()) {
        if (!source()) show(unwritten!)
        return
      }
      try {
        const [file, draft] = await Promise.all([api.get<WorkflowSource>(path), drafts.load()])
        show(file)
        setLoadError(null)
        if (!draft) return
        if (draft.text === file.text && draft.applied === file.text) return void drafts.flush()
        batch(() => {
          setWorking({ text: draft.text, applied: draft.applied, definition: draft.definition })
          setBase({ hash: draft.baseHash, definition: draft.base })
          setCommentsAllowed(draft.commentsAllowed === true)
        })
        void checkNow().catch(() => {})
      } catch (error) {
        setLoadError(errorText(error))
      }
    },
    edit: (next) => change({ text: next }, 'text'),
    apply: () =>
      busyWith(async () => {
        const { text: subject, check } = await checkNow()
        if (!check.definition) return false
        change({ definition: check.definition, applied: subject })
        return true
      }),
    format: () =>
      busyWith(async () => {
        const { check } = await checkNow()
        if (check.toml == null) return false
        change({ text: check.toml })
        return true
      }),
    revert: () => change({ text: applied() }),
    save,
    async discard() {
      const file = source()
      if (!file) return
      batch(() => {
        change(fromSource(file))
        setBase({ hash: file.hash, definition: file.definition })
        report(file)
        setGone(false)
        setCommentsAllowed(false)
      })
      await drafts.flush()
    },
    async keepMine() {
      const theirs = source()
      const from = base()
      if (!theirs || !from) throw new Error('The workflow hasn’t loaded yet.')
      const mine = (await checkNow()).check.definition ?? working().definition
      if (from.definition && mine && theirs.definition) {
        const merged = mergeWorkflow(from.definition, mine, theirs.definition)
        const written = await api.post<WorkflowCheck>(`${path}/validate`, { definition: merged })
        if (written.toml != null) change({ text: written.toml, applied: written.toml, definition: written.definition ?? merged })
      }
      setBase({ hash: theirs.hash, definition: theirs.definition })
      scheduleCheckAndDraft(false)
      return save()
    },
    flush: drafts.flush,
    remove: () => busyWith(() => api.del(path)),
    duplicate: () => busyWith(() => api.post<WorkflowSource>(`${path}/duplicate`)),
    claude,
    schedules: async () => (await api.get<WorkflowTriggers>(`/v1/worktrees/${encodeURIComponent(worktreeId)}/workflow-triggers`)).triggers
      .filter((trigger) => trigger.workflowId === refId(ref) && trigger.schedule),
    dispose() {
      clearTimeout(checkTimer)
      drafts.dispose()
      claude.discard()
    },
  }
}

/**
 * The workflow each worktree's editor shows. An editor that's closed keeps its edits, and its draft,
 * until the workflow is opened again; one that's untouched reads the file afresh.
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
    /** Shows a new workflow that isn't written yet, as `unwritten` says it would be, for Claude to draft. */
    draft(worktreeId: string, unwritten: WorkflowSource): WorkflowEditor {
      const ref = { layer: unwritten.layer, file: unwritten.file }
      editors.get(key(worktreeId, ref))?.dispose()
      const editor = createWorkflowEditor(api, worktreeId, ref, unwritten)
      editors.set(key(worktreeId, ref), editor)
      void editor.load()
      setShown({ ...shown(), [worktreeId]: editor })
      return editor
    },
    /** Puts the worktree's tool back on its runs, keeping the draft of the workflow it showed. */
    close(worktreeId: string): void {
      void shown()[worktreeId]?.flush()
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
