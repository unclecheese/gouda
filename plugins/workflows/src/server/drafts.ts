import { openDatabase, type Database } from '@gouda/server/db.ts'
import { badRequest } from '@gouda/server/http.ts'
import type { SaveWorkflowDraft, WorkflowDef, WorkflowDraft, WorkflowRef } from '../contract.ts'

// Append-only. A personal workflow's draft has an empty worktree id, since every worktree edits the same file.
const MIGRATIONS = [
  `CREATE TABLE workflow_drafts (
    worktree_id TEXT NOT NULL,
    workflow_id TEXT NOT NULL,
    base_hash TEXT NOT NULL,
    base_json TEXT,
    def_json TEXT,
    text TEXT NOT NULL,
    applied TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (worktree_id, workflow_id)
  );`,
]

type DraftRow = { base_hash: string; base_json: string | null; def_json: string | null; text: string; applied: string; updated_at: number }

const fromJson = (json: string | null): WorkflowDef | null => (json == null ? null : (JSON.parse(json) as WorkflowDef))

const isTable = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** A draft as a route was sent it, refused unless every part is there. */
export function draftBody(body: Partial<Record<keyof SaveWorkflowDraft, unknown>>): SaveWorkflowDraft {
  const { baseHash, base, definition, text, applied } = body
  const definitionOrNull = (value: unknown) => value === null || isTable(value)
  if (typeof baseHash !== 'string' || typeof text !== 'string' || typeof applied !== 'string' || !definitionOrNull(base) || !definitionOrNull(definition)) {
    throw badRequest('invalid_body', 'A draft is the base hash and definition, the definition, its applied text and the text being edited.')
  }
  return { baseHash, base: base as WorkflowDef | null, definition: definition as WorkflowDef | null, text, applied }
}

/** Where a draft is kept: the worktree's for a repo file, and nobody's in particular for a personal one. */
const keyOf = (worktreeId: string, ref: WorkflowRef): [string, string] => [ref.layer === 'repo' ? worktreeId : '', `${ref.layer}:${ref.file}`]

/** Unsaved edits to workflow files, kept apart from the runs: they outlive any run and belong to no file until saved. */
export class DraftStore {
  readonly #db: Database

  constructor(dataDir: string) {
    this.#db = openDatabase(dataDir, 'workflow-drafts.sqlite', MIGRATIONS)
  }

  close(): void {
    this.#db.close()
  }

  get(worktreeId: string, ref: WorkflowRef): WorkflowDraft | null {
    const row = this.#db.get<DraftRow>('SELECT * FROM workflow_drafts WHERE worktree_id = ? AND workflow_id = ?', ...keyOf(worktreeId, ref))
    if (!row) return null
    return { baseHash: row.base_hash, base: fromJson(row.base_json), definition: fromJson(row.def_json), text: row.text, applied: row.applied, updatedAt: row.updated_at }
  }

  put(worktreeId: string, ref: WorkflowRef, draft: SaveWorkflowDraft): WorkflowDraft {
    const updatedAt = Date.now()
    const encode = (def: WorkflowDef | null) => (def == null ? null : JSON.stringify(def))
    this.#db.run(
      `INSERT INTO workflow_drafts (worktree_id, workflow_id, base_hash, base_json, def_json, text, applied, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (worktree_id, workflow_id) DO UPDATE SET base_hash = excluded.base_hash, base_json = excluded.base_json, def_json = excluded.def_json,
         text = excluded.text, applied = excluded.applied, updated_at = excluded.updated_at`,
      ...keyOf(worktreeId, ref), draft.baseHash, encode(draft.base), encode(draft.definition), draft.text, draft.applied, updatedAt,
    )
    return { ...draft, updatedAt }
  }

  remove(worktreeId: string, ref: WorkflowRef): void {
    this.#db.run('DELETE FROM workflow_drafts WHERE worktree_id = ? AND workflow_id = ?', ...keyOf(worktreeId, ref))
  }

  /** Drops a deleted worktree's drafts. */
  removeWorktree(worktreeId: string): void {
    this.#db.run('DELETE FROM workflow_drafts WHERE worktree_id = ?', worktreeId)
  }
}
