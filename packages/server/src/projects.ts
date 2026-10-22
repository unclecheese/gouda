import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { basename } from 'node:path'
import type { Project, ProjectRemotes } from '@gouda/protocol/domain.ts'
import { allocateColour } from '@gouda/core/colour.ts'
import { isAllowedRemoteUrl, isSafeRemoteName } from '@gouda/core/remotes.ts'
import { slugify } from '@gouda/core/slug.ts'
import { testPatternProblem } from '@gouda/core/test-files.ts'
import type { Database, Row } from './db.ts'
import type { EventBus } from './events.ts'
import type { Git } from './git.ts'
import { badRequest, conflict, notFound } from './http.ts'
import { findIcon, validIconPath } from './project-icons.ts'
import type { WorktreeStore } from './worktrees.ts'

const toProject = (row: Row): Project => ({
  id: row.id as string,
  name: row.name as string,
  slug: row.slug as string,
  repoPath: row.repo_path as string,
  colour: row.colour as string,
  label: (row.label as string | null) ?? null,
  iconPath: (row.icon_path as string | null) ?? null,
  iconBackground: row.icon_background === 1,
  githubRepo: (row.github_repo as string | null) ?? null,
  baseRemote: row.base_remote as string,
  defaultBranch: row.default_branch as string,
  postCreateCommand: (row.post_create_command as string | null) ?? null,
  testPatterns: row.test_patterns ? (JSON.parse(row.test_patterns as string) as string[]) : null,
  order: row.sort as number,
  createdAt: row.created_at as number,
})

export type ProjectPatch = { name?: unknown; postCreateCommand?: unknown; colour?: unknown; label?: unknown; iconPath?: unknown; iconBackground?: unknown; baseRemote?: unknown; testPatterns?: unknown }

const MAX_TEST_PATTERNS = 50
const MAX_TEST_PATTERN_LENGTH = 200

/** A project's test patterns as sent, without blank lines, or null for the defaults: null, or a list with nothing in it. */
function readTestPatterns(input: unknown): string[] | null {
  if (input == null) return null
  if (!Array.isArray(input) || input.some((line) => typeof line !== 'string')) throw badRequest('invalid_test_patterns', 'Test patterns are a list of globs or /regular expressions/.')
  const lines = (input as string[]).map((line) => line.trim()).filter(Boolean)
  if (lines.length > MAX_TEST_PATTERNS) throw badRequest('invalid_test_patterns', `A project has up to ${MAX_TEST_PATTERNS} test patterns.`)
  for (const line of lines) {
    if (line.length > MAX_TEST_PATTERN_LENGTH) throw badRequest('invalid_test_patterns', `Test patterns are up to ${MAX_TEST_PATTERN_LENGTH} characters.`)
    const problem = testPatternProblem(line)
    if (problem) throw badRequest('invalid_test_patterns', problem)
  }
  return lines.length ? lines : null
}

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
    const baseRemote = await this.#git.baseRemote(repoPath)
    const project: Project = {
      id: randomUUID(),
      name,
      slug: slugify(name),
      repoPath,
      colour: allocateColour(this.list().map((p) => p.colour)),
      label: null,
      iconPath: await findIcon(repoPath),
      iconBackground: false,
      githubRepo: await this.#githubRepo(repoPath, baseRemote),
      baseRemote,
      defaultBranch: await this.#git.defaultBranch(repoPath, baseRemote),
      postCreateCommand: null,
      testPatterns: null,
      order: (this.#db.get<{ n: number }>('SELECT COALESCE(MAX(sort), -1) + 1 AS n FROM projects')?.n) ?? 0,
      createdAt: Date.now(),
    }
    const branch = (await this.#git.currentBranch(repoPath)) ?? project.defaultBranch
    this.#db.transaction(() => {
      this.#db.run(
        `INSERT INTO projects (id, name, slug, repo_path, colour, label, icon_path, icon_scanned, github_repo, base_remote, default_branch, post_create_command, sort, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
        project.id, project.name, project.slug, project.repoPath, project.colour, project.label, project.iconPath, project.githubRepo,
        project.baseRemote, project.defaultBranch, project.postCreateCommand, project.order, project.createdAt,
      )
      this.#worktrees.insertPrimary(project, branch)
    })
    this.#events.publish('projects:changed')
    this.#events.publish('worktrees:changed', { projectId: project.id })
    return project
  }

  async update(id: string, input: ProjectPatch): Promise<Project> {
    const project = this.get(id)
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : project.name
    const postCreate = 'postCreateCommand' in input
      ? (typeof input.postCreateCommand === 'string' ? input.postCreateCommand.trim() || null : null)
      : project.postCreateCommand
    let colour = project.colour
    if ('colour' in input) {
      if (typeof input.colour !== 'string' || !/^#[0-9a-f]{6}$/i.test(input.colour)) throw badRequest('invalid_colour', 'Colours are hex, like #ff9357.')
      colour = input.colour.toLowerCase()
    }
    let label = project.label
    if ('label' in input) {
      label = typeof input.label === 'string' && input.label.trim() ? input.label.trim() : null
      if (label && [...label].length > 3) throw badRequest('invalid_label', 'Labels are up to three characters.')
    }
    let iconPath = project.iconPath
    if ('iconPath' in input) iconPath = input.iconPath == null ? null : validIconPath(project.repoPath, String(input.iconPath))
    let iconBackground = project.iconBackground
    if ('iconBackground' in input) {
      if (typeof input.iconBackground !== 'boolean') throw badRequest('invalid_icon_background', 'iconBackground is true or false.')
      iconBackground = input.iconBackground
    }
    const testPatterns = 'testPatterns' in input ? readTestPatterns(input.testPatterns) : project.testPatterns
    if ('baseRemote' in input) await this.#setBaseRemote(project, input.baseRemote)
    this.#db.run(
      'UPDATE projects SET name = ?, slug = ?, post_create_command = ?, colour = ?, label = ?, icon_path = ?, icon_background = ?, test_patterns = ? WHERE id = ?',
      name, slugify(name), postCreate, colour, label, iconPath, iconBackground ? 1 : 0, testPatterns ? JSON.stringify(testPatterns) : null, id,
    )
    this.#events.publish('projects:changed')
    return this.get(id)
  }

  /** The project's remotes, read live from git. */
  async remotes(id: string): Promise<ProjectRemotes> {
    const project = this.get(id)
    const remotes = (await this.#git.remotes(project.repoPath)).map(({ name, fetchUrl, githubRepo }) => ({ name, url: fetchUrl, githubRepo }))
    return { base: project.baseRemote, remotes }
  }

  /** The project's remotes, with the GitHub repo re-read from the base remote's, in case it changed outside Gouda. */
  async refreshRemotes(id: string): Promise<ProjectRemotes> {
    const remotes = await this.remotes(id)
    this.#rederive(this.get(id), remotes.remotes.find((r) => r.name === remotes.base)?.githubRepo ?? null)
    return remotes
  }

  async addRemote(id: string, input: { name?: unknown; url?: unknown }): Promise<ProjectRemotes> {
    const project = this.get(id)
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    const url = typeof input.url === 'string' ? input.url.trim() : ''
    if (!isSafeRemoteName(name)) throw badRequest('bad_remote_name', `"${name}" isn't a usable remote name.`)
    if (!isAllowedRemoteUrl(url)) throw badRequest('bad_remote_url', 'Remote URLs start with https://, ssh:// or git://, look like user@host:path, or are absolute paths.')
    if (await this.#git.remote(project.repoPath, name)) throw conflict('remote_exists', `There's already a remote called ${name}.`)
    await this.#git.run(project.repoPath, ['remote', 'add', '--', name, url])
    return this.refreshRemotes(id)
  }

  /** Removes a remote, with its remote-tracking branches. The base remote can't go: pull requests would have nowhere to go. */
  async removeRemote(id: string, name: string): Promise<ProjectRemotes> {
    const project = this.get(id)
    if (name === project.baseRemote) throw conflict('remote_in_use', `Pull requests go to ${name}. Use another remote for pull requests first.`)
    if (!(await this.#git.remote(project.repoPath, name))) throw notFound('Remote')
    await this.#git.run(project.repoPath, ['remote', 'remove', '--', name])
    return this.refreshRemotes(id)
  }

  async #setBaseRemote(project: Project, input: unknown): Promise<void> {
    const remote = typeof input === 'string' ? await this.#git.remote(project.repoPath, input) : null
    if (!remote) throw badRequest('unknown_remote', `${String(input)} isn't one of this project's remotes.`)
    if (remote.name === project.baseRemote) return
    const defaultBranch = await this.#git.defaultBranch(project.repoPath, remote.name, { ask: true })
    this.#db.run('UPDATE projects SET base_remote = ?, github_repo = ?, default_branch = ? WHERE id = ?', remote.name, remote.githubRepo, defaultBranch, project.id)
  }

  /** Keeps the stored GitHub repo the base remote's, telling everyone when it moves. */
  #rederive(project: Project, githubRepo: string | null): void {
    if (githubRepo === project.githubRepo) return
    this.#db.run('UPDATE projects SET github_repo = ? WHERE id = ?', githubRepo, project.id)
    this.#events.publish('projects:changed')
  }

  async #githubRepo(repoPath: string, remote: string): Promise<string | null> {
    return (await this.#git.remote(repoPath, remote))?.githubRepo ?? null
  }

  /** Re-reads every project's GitHub repo from its base remote, which may have changed while Gouda wasn't running. */
  async rereadGitHubRepos(isClosed: () => boolean): Promise<void> {
    for (const project of this.list()) {
      if (isClosed()) return
      await this.refreshRemotes(project.id).catch(() => {})
    }
  }

  /** Looks for icons in projects added before icons existed. Each project is only ever scanned once. */
  async scanIcons(isClosed: () => boolean): Promise<void> {
    const rows = this.#db.all<{ id: string; repo_path: string }>('SELECT id, repo_path FROM projects WHERE icon_scanned = 0')
    for (const row of rows) {
      const iconPath = await findIcon(row.repo_path).catch(() => null)
      if (isClosed()) return
      this.#db.run('UPDATE projects SET icon_path = COALESCE(icon_path, ?), icon_scanned = 1 WHERE id = ?', iconPath, row.id)
    }
    if (rows.length) this.#events.publish('projects:changed')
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
