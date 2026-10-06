import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { basename } from 'node:path'
import type { Project } from '@gouda/protocol/domain.ts'
import { allocateColour } from '@gouda/core/colour.ts'
import { githubRepoFromRemote, slugify } from '@gouda/core/slug.ts'
import type { Database, Row } from './db.ts'
import type { EventBus } from './events.ts'
import type { Git } from './git.ts'
import { badRequest, conflict, notFound } from './http.ts'
import type { WorktreeStore } from './worktrees.ts'

const toProject = (row: Row): Project => ({
  id: row.id as string,
  name: row.name as string,
  slug: row.slug as string,
  repoPath: row.repo_path as string,
  colour: row.colour as string,
  githubRepo: (row.github_repo as string | null) ?? null,
  defaultBranch: row.default_branch as string,
  postCreateCommand: (row.post_create_command as string | null) ?? null,
  order: row.sort as number,
  createdAt: row.created_at as number,
})

export class ProjectStore {
  readonly #db: Database
  readonly #events: EventBus
  readonly #git: Git
  readonly #worktrees: WorktreeStore

  constructor(deps: { db: Database; events: EventBus; git: Git; worktrees: WorktreeStore }) {
    this.#db = deps.db
    this.#events = deps.events
    this.#git = deps.git
    this.#worktrees = deps.worktrees
  }

  list(): Project[] {
    return this.#db.all('SELECT * FROM projects ORDER BY sort, created_at').map(toProject)
  }

  get(id: string): Project {
    const row = this.#db.get('SELECT * FROM projects WHERE id = ?', id)
    if (!row) throw notFound('Project')
    return toProject(row)
  }

  async add(input: { path: string; name?: string }): Promise<Project> {
    const path = typeof input.path === 'string' ? input.path.trim() : ''
    if (!path || !existsSync(path)) throw badRequest('not_a_repo', `${path || 'That folder'} doesn't exist.`)
    const top = await this.#git.toplevel(realpathSync(path))
    if (!top) throw badRequest('not_a_repo', `${path} isn't a git repository.`)
    const repoPath = realpathSync(top)
    if (this.#db.get('SELECT id FROM projects WHERE repo_path = ?', repoPath)) {
      throw conflict('duplicate_project', `${repoPath} is already a project.`)
    }

    const name = input.name?.trim() || basename(repoPath)
    const remote = await this.#git.remoteUrl(repoPath)
    const project: Project = {
      id: randomUUID(),
      name,
      slug: slugify(name),
      repoPath,
      colour: allocateColour(this.list().map((p) => p.colour)),
      githubRepo: remote ? githubRepoFromRemote(remote) : null,
      defaultBranch: await this.#git.defaultBranch(repoPath),
      postCreateCommand: null,
      order: (this.#db.get<{ n: number }>('SELECT COALESCE(MAX(sort), -1) + 1 AS n FROM projects')?.n) ?? 0,
      createdAt: Date.now(),
    }
    const branch = (await this.#git.currentBranch(repoPath)) ?? project.defaultBranch
    this.#db.transaction(() => {
      this.#db.run(
        `INSERT INTO projects (id, name, slug, repo_path, colour, github_repo, default_branch, post_create_command, sort, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        project.id, project.name, project.slug, project.repoPath, project.colour, project.githubRepo,
        project.defaultBranch, project.postCreateCommand, project.order, project.createdAt,
      )
      this.#worktrees.insertPrimary(project, branch)
    })
    this.#events.publish('projects:changed')
    this.#events.publish('worktrees:changed', { projectId: project.id })
    return project
  }

  update(id: string, input: { name?: string; postCreateCommand?: string | null }): Project {
    const project = this.get(id)
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : project.name
    const postCreate = 'postCreateCommand' in input
      ? (typeof input.postCreateCommand === 'string' ? input.postCreateCommand.trim() || null : null)
      : project.postCreateCommand
    this.#db.run('UPDATE projects SET name = ?, slug = ?, post_create_command = ? WHERE id = ?', name, slugify(name), postCreate, id)
    this.#events.publish('projects:changed')
    return this.get(id)
  }

  remove(id: string): void {
    this.get(id)
    this.#db.transaction(() => {
      this.#db.run('DELETE FROM projects WHERE id = ?', id)
      this.#db.run('DELETE FROM worktrees WHERE project_id = ?', id)
    })
    this.#events.publish('projects:changed')
    this.#events.publish('worktrees:changed', { projectId: id })
  }

  reorder(ids: string[]): void {
    if (!Array.isArray(ids)) throw badRequest('invalid_order', 'ids must be an array.')
    this.#db.transaction(() => ids.forEach((id, index) => this.#db.run('UPDATE projects SET sort = ? WHERE id = ?', index, id)))
    this.#events.publish('projects:changed')
  }
}
