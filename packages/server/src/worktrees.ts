import { randomUUID } from 'node:crypto'
import { followsCheckout, MAIN, type Project, type ProvisioningState, type Worktree, type WorktreeCreated, type WorktreeFollowed, type WorktreeOrigin } from '@gouda/protocol/domain.ts'
import type { Database, Row } from './db.ts'
import type { EventBus } from './events.ts'
import { notFound } from './http.ts'

export const toWorktree = (row: Row): Worktree => ({
  id: row.id as string,
  projectId: row.project_id as string,
  name: row.name as string,
  branch: row.branch as string,
  path: row.path as string,
  isPrimary: row.is_primary === 1,
  archivedAt: (row.archived_at as number | null) ?? null,
  prNumber: (row.pr_number as number | null) ?? null,
  provisioning: row.provisioning ? (JSON.parse(row.provisioning as string) as ProvisioningState) : null,
  ...(row.origin ? { origin: JSON.parse(row.origin as string) as WorktreeOrigin } : {}),
  order: row.sort as number,
  createdAt: row.created_at as number,
})

export class WorktreeStore {
  readonly #db: Database
  readonly #events: EventBus

  constructor(db: Database, events: EventBus) {
    this.#db = db
    this.#events = events
  }

  list(projectId?: string): Worktree[] {
    const rows = projectId
      ? this.#db.all('SELECT * FROM worktrees WHERE project_id = ? ORDER BY is_primary DESC, sort, created_at', projectId)
      : this.#db.all('SELECT * FROM worktrees ORDER BY is_primary DESC, sort, created_at')
    return rows.map(toWorktree)
  }

  get(id: string): Worktree {
    const row = this.#db.get('SELECT * FROM worktrees WHERE id = ?', id)
    if (!row) throw notFound('Worktree')
    return toWorktree(row)
  }

  /** The project folder, named Main whatever its branch. */
  insertPrimary(project: Project, branch: string): Worktree {
    return this.insert({ projectId: project.id, name: MAIN, nameCustom: true, branch, path: project.repoPath, isPrimary: true, provisioning: null })
  }

  /** Names the project folder Main, keeping the name as its branch changes. */
  nameMain(id: string): Worktree {
    const row = this.#db.get<{ name: string; name_custom: number }>('SELECT name, name_custom FROM worktrees WHERE id = ?', id)
    if (row?.name === MAIN && row.name_custom) return this.get(id)
    this.#db.run('UPDATE worktrees SET name = ?, name_custom = 1 WHERE id = ?', MAIN, id)
    const worktree = this.get(id)
    this.changed(worktree.projectId)
    return worktree
  }

  /** `nameCustom` marks a name the user typed; otherwise the name is the branch's and follows it. */
  insert(input: Pick<Worktree, 'projectId' | 'name' | 'branch' | 'path' | 'isPrimary' | 'provisioning' | 'origin'> & { nameCustom?: boolean }): Worktree {
    const id = randomUUID()
    const order = this.#db.get<{ n: number }>('SELECT COALESCE(MAX(sort), -1) + 1 AS n FROM worktrees WHERE project_id = ?', input.projectId)?.n ?? 0
    this.#db.run(
      `INSERT INTO worktrees (id, project_id, name, branch, path, is_primary, archived_at, pr_number, provisioning, sort, created_at, name_custom, origin)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
      id, input.projectId, input.name, input.branch, input.path, input.isPrimary ? 1 : 0,
      input.provisioning ? JSON.stringify(input.provisioning) : null, order, Date.now(), input.nameCustom ? 1 : 0,
      input.origin ? JSON.stringify(input.origin) : null,
    )
    this.changed(input.projectId)
    return this.get(id)
  }

  /**
   * Moves a worktree to the branch now checked out in it, renaming it too unless the user named it. One a
   * workflow or a schedule made stays on its branch.
   */
  followBranch(id: string, branch: string): Worktree {
    const current = this.get(id)
    if (!followsCheckout(current)) return current
    const row = this.#db.get<{ name_custom: number }>('SELECT name_custom FROM worktrees WHERE id = ?', id)!
    const name = row.name_custom ? current.name : branch
    if (current.branch === branch && current.name === name) return current
    this.#db.run('UPDATE worktrees SET branch = ?, name = ? WHERE id = ?', branch, name, id)
    const worktree = this.get(id)
    this.changed(worktree.projectId)
    if (current.branch !== branch) {
      this.#events.publish('worktrees:followed', { projectId: worktree.projectId, worktreeId: id, branch, from: current.branch } satisfies WorktreeFollowed)
    }
    return worktree
  }

  update(id: string, patch: Partial<Pick<Worktree, 'provisioning' | 'archivedAt' | 'prNumber' | 'branch' | 'path'>>): Worktree {
    const current = this.get(id)
    const next = { ...current, ...patch }
    this.#db.run(
      'UPDATE worktrees SET provisioning = ?, archived_at = ?, pr_number = ?, branch = ?, path = ? WHERE id = ?',
      next.provisioning ? JSON.stringify(next.provisioning) : null, next.archivedAt, next.prNumber, next.branch, next.path, id,
    )
    const updated = this.get(id)
    this.changed(updated.projectId)
    return updated
  }

  delete(id: string): void {
    const worktree = this.get(id)
    this.#db.run('DELETE FROM worktrees WHERE id = ?', id)
    this.changed(worktree.projectId)
  }

  changed(projectId: string): void {
    this.#events.publish('worktrees:changed', { projectId })
  }

  /** Says a new worktree is ready to work in. */
  created(worktree: Worktree, base: string | null): void {
    this.#events.publish('worktrees:created', { projectId: worktree.projectId, worktreeId: worktree.id, origin: worktree.origin ?? null, base } satisfies WorktreeCreated)
  }
}
