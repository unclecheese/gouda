import { basicSetup } from 'codemirror'
import { Compartment, EditorState, Prec, type Extension, type Text, type TransactionSpec } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { createSignal, type Accessor } from 'solid-js'
import { messageOf } from '../errors.ts'
import { languageFor } from './language.ts'
import { codeTheme } from './theme.ts'

/** How long typing has to pause before a dirty document saves itself. */
export const AUTOSAVE_MS = 1500

/** Where a document's text comes from and goes back to. */
export type CodeDocumentSource = {
  /** The text as the source holds it now. */
  text: string
  /** Picks the grammar by file name, e.g. `src/app.ts` or `scratch.sql`. Plain text when absent or unknown. */
  path?: string
  /**
   * What the source holds, when `text` is unsaved text from before (a recovery). The document opens
   * dirty and holds that text, saving nothing until an edit, `save()` or `revert()`.
   */
  saved?: string
  /** Writes the text back. A rejection keeps the document dirty and shows up in `error`. */
  save(text: string): Promise<unknown>
}

export type ReplaceOptions = {
  /** Replace only if the document still reads exactly this, so a programmatic write can't clobber an edit made meanwhile. */
  expectedText?: string
  /** The new text is what the source now holds (a reload), so the document is clean afterwards. */
  saved?: boolean
}

const language = new Compartment()
const host = new Compartment()

/** The compartment `CodeEditor` fills with its own extensions whenever it shows a document. */
export const hostExtensions = host

/**
 * One document's text, undo history and grammar, kept while no editor shows it, and its autosave:
 * an edit saves after `AUTOSAVE_MS` of quiet, and blur, ⌘S, switching away or closing save at once.
 */
export class CodeDocument {
  readonly dirty: Accessor<boolean>
  readonly saving: Accessor<boolean>
  /** Whether the document still holds the unsaved text it opened with, untouched. Nothing saves it meanwhile. */
  readonly held: Accessor<boolean>
  /** Why the last save failed, until one succeeds. */
  readonly error: Accessor<string | null>
  /** The text the source holds, as far as the document knows: as opened, then as last saved or reloaded. */
  readonly saved: Accessor<Text>
  #key: string
  #path: string | undefined
  #save: (text: string) => Promise<unknown>
  readonly #setDirty: (dirty: boolean) => void
  readonly #setSaving: (saving: boolean) => void
  readonly #setHeld: (held: boolean) => void
  readonly #setError: (error: string | null) => void
  readonly #setSaved: (saved: Text) => void
  #state: EditorState
  #view: EditorView | null = null
  #timer: ReturnType<typeof setTimeout> | undefined
  #pending: Promise<void> | null = null
  #reveal: number | null = null
  #focus = false
  #grammar: Extension = []
  #grammarAsked = 0
  #forgotten = false
  #pauses = 0
  #resumed: Promise<void> | null = null
  #resume: () => void = () => {}

  constructor(key: string, source: CodeDocumentSource) {
    this.#key = key
    this.#path = source.path
    this.#save = source.save
    const [dirty, setDirty] = createSignal(false)
    const [saving, setSaving] = createSignal(false)
    const [error, setError] = createSignal<string | null>(null)
    this.dirty = dirty
    this.saving = saving
    this.error = error
    this.#setDirty = setDirty
    this.#setSaving = setSaving
    this.#setError = setError
    this.#state = EditorState.create({ doc: source.text, extensions: this.#extensions(source.text) })
    const [saved, setSaved] = createSignal(source.saved === undefined ? this.#state.doc : this.#state.toText(source.saved))
    this.saved = saved
    this.#setSaved = setSaved
    const [held, setHeld] = createSignal(this.#isDirty())
    this.held = held
    this.#setHeld = setHeld
    setDirty(held())
    this.#pickGrammar()
  }

  get key(): string {
    return this.#key
  }

  get path(): string | undefined {
    return this.#path
  }

  /** Takes a new key, save target and grammar, keeping the text, selection and undo history. */
  rekey(key: string, source: Pick<CodeDocumentSource, 'path' | 'save'>): void {
    this.#key = key
    this.#path = source.path
    this.#save = source.save
    this.#pickGrammar()
  }

  /** The current editor state: text, selection and history. */
  get state(): EditorState {
    return this.#state
  }

  text(): string {
    return this.#state.sliceDoc()
  }

  /**
   * Replaces the whole text as one undoable edit. Returns false, changing nothing, when
   * `expectedText` is given and the document no longer matches it.
   */
  replace(text: string, options: ReplaceOptions = {}): boolean {
    if (options.expectedText !== undefined && this.text() !== options.expectedText) return false
    const changes = { from: 0, to: this.#state.doc.length, insert: text }
    let transaction
    try {
      transaction = this.#state.update({ changes })
    } catch {
      this.#plainText()
      transaction = this.#state.update({ changes })
    }
    if (options.saved) this.#setSaved(transaction.state.doc)
    if (this.#view) this.#view.dispatch(transaction)
    else this.#apply(transaction.state, transaction.docChanged)
    if (options.saved) this.#setDirty(this.#isDirty())
    this.#pickGrammar()
    return true
  }

  /**
   * Puts the cursor at the start of `line` (1-based, clamped to the document) and scrolls it to the
   * middle of the editor. A document no editor shows scrolls when one next shows it.
   */
  revealLine(line: number): void {
    const { doc } = this.#state
    const at = doc.line(Math.min(Math.max(1, Math.trunc(line)), doc.lines)).from
    if (!this.#view) {
      this.#state = this.#state.update({ selection: { anchor: at } }).state
      this.#reveal = at
      return
    }
    this.#view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }) })
    this.#view.focus()
  }

  /** Puts the reader in the editor showing this document, or in the next one to show it. */
  focus(): void {
    if (this.#view) this.#view.focus()
    else this.#focus = true
  }

  /** Puts the saved text back, dropping unsaved changes. */
  revert(): void {
    const saved = this.saved()
    this.replace(saved.sliceString(0, saved.length, this.#state.lineBreak), { saved: true })
  }

  /** `flush`, including held text. */
  save(): Promise<void> {
    this.#setHeld(false)
    return this.flush()
  }

  /** Saves now if dirty and not held. Resolves once the text on screen at the call is saved; rejects if a save fails. */
  flush(): Promise<void> {
    clearTimeout(this.#timer)
    if (this.#forgotten) return Promise.resolve()
    if (this.#resumed) return this.#resumed.then(() => this.flush())
    if (this.#pending) return this.#pending.then(() => this.flush())
    if (!this.#isDirty() || this.held()) return Promise.resolve()
    const submitted = this.#state.doc
    this.#setSaving(true)
    this.#pending = this.#save(this.text()).then(
      () => {
        this.#setSaved(submitted)
        this.#setError(null)
      },
      (error: unknown) => {
        this.#setError(messageOf(error))
        throw error
      },
    ).finally(() => {
      this.#pending = null
      this.#setSaving(false)
      this.#setDirty(this.#isDirty())
    })
    return this.#pending
  }

  /** Stops saving for good, dropping any autosave due, e.g. once the file is gone. A save already sent still lands. */
  forget(): void {
    this.#forgotten = true
    clearTimeout(this.#timer)
    this.#resume()
  }

  /**
   * Holds off saving, dropping any autosave due, until the returned function is called, e.g. while
   * the file is renamed or deleted. A flush meanwhile waits, and edits meanwhile autosave once it resumes.
   */
  pause(): () => void {
    clearTimeout(this.#timer)
    if (this.#pauses++ === 0) this.#resumed = new Promise((resolve) => (this.#resume = resolve))
    let resumed = false
    return () => {
      if (resumed) return
      resumed = true
      if (--this.#pauses > 0) return
      this.#resumed = null
      this.#resume()
      this.#autosave()
    }
  }

  /** `CodeEditor` hands its view over while it shows this document, and takes the state from here. */
  attach(view: EditorView): EditorState {
    this.#view = view
    const at = this.#reveal
    const focus = this.#focus
    this.#reveal = null
    this.#focus = false
    if (at !== null || focus) {
      // The editor takes this state, and may restore an older selection, once attach returns, so the reveal waits for that.
      queueMicrotask(() => {
        if (this.#view !== view) return
        if (at !== null) view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'center' }) })
        view.focus()
      })
    }
    return this.#state
  }

  detach(view: EditorView): void {
    if (this.#view === view) this.#view = null
  }

  #extensions(text: string): Extension {
    const flush = () => void this.flush().catch(() => {})
    const save = () => void this.save().catch(() => {})
    return [
      basicSetup,
      codeTheme,
      text.includes('\r\n') ? EditorState.lineSeparator.of('\r\n') : [],
      language.of([]),
      host.of([]),
      Prec.high(keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => (save(), true) }])),
      EditorView.domEventHandlers({ blur: flush }),
      EditorView.updateListener.of((update) => {
        if (update.view === this.#view) this.#apply(update.state, update.docChanged)
      }),
    ]
  }

  /** Applies a transaction, through the editor while one shows the document. */
  dispatch(spec: TransactionSpec): void {
    if (this.#view) this.#view.dispatch(spec)
    else this.#state = this.#state.update(spec).state
  }

  #apply(state: EditorState, docChanged: boolean): void {
    this.#state = state
    if (!docChanged) return
    this.#setHeld(false)
    this.#setDirty(this.#isDirty())
    this.#autosave()
  }

  #autosave(): void {
    clearTimeout(this.#timer)
    if (this.#isDirty() && !this.#resumed && !this.#forgotten) this.#timer = setTimeout(() => void this.flush().catch(() => {}), AUTOSAVE_MS)
  }

  /** Loads the grammar for the path and the text's length. One that throws while parsing leaves the text plain. */
  #pickGrammar(): void {
    if (!this.#path) return
    const ask = ++this.#grammarAsked
    void languageFor(this.#path, this.#state.doc.length).then((grammar) => {
      if (ask !== this.#grammarAsked || grammar === this.#grammar) return
      try {
        this.dispatch({ effects: language.reconfigure(grammar) })
        this.#grammar = grammar
      } catch {
        this.#plainText()
      }
    })
  }

  #plainText(): void {
    this.#grammar = []
    this.dispatch({ effects: language.reconfigure([]) })
  }

  #isDirty(): boolean {
    return !this.#state.doc.eq(this.saved())
  }
}

/** Documents kept by key, so switching between them keeps each one's text and undo history. */
export type DocumentPool = {
  get(key: string): CodeDocument | undefined
  /** The pooled document for `key`, created from `source` the first time. */
  open(key: string, source: CodeDocumentSource): CodeDocument
  /** Saves and drops a document. Rejects, keeping it, if the save fails. */
  close(key: string): Promise<void>
  /** Drops a document without saving it, and it never saves again. */
  forget(key: string): void
  /**
   * Moves the document at `from` to `to`, keeping its text and undo history. One already at `to` is
   * forgotten, so it never saves over the moved one.
   * From then on it saves through `source.save` and takes its grammar from `source.path`.
   */
  rename(from: string, to: string, source: Pick<CodeDocumentSource, 'path' | 'save'>): CodeDocument | undefined
  keys(): string[]
  /** Saves every dirty document. */
  flushAll(): Promise<void>
}

export function createDocumentPool(): DocumentPool {
  const documents = new Map<string, CodeDocument>()
  return {
    get: (key) => documents.get(key),
    open(key, source) {
      let document = documents.get(key)
      if (!document) documents.set(key, (document = new CodeDocument(key, source)))
      return document
    },
    async close(key) {
      await documents.get(key)?.flush()
      documents.delete(key)
    },
    forget(key) {
      documents.get(key)?.forget()
      documents.delete(key)
    },
    rename(from, to, source) {
      const document = documents.get(from)
      if (!document) return undefined
      const replaced = documents.get(to)
      if (replaced !== document) replaced?.forget()
      documents.delete(from)
      documents.set(to, document)
      document.rekey(to, source)
      return document
    },
    keys: () => [...documents.keys()],
    async flushAll() {
      await Promise.all([...documents.values()].map((document) => document.flush()))
    },
  }
}
