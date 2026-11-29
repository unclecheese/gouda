import { randomUUID } from 'node:crypto'
import { openDatabase, type Database } from '@gouda/server/db.ts'
import { badRequest, conflict, notFound } from '@gouda/server/http.ts'
import { decryptSecret, encryptSecret } from '@gouda/server/secrets.ts'
import {
  AUTH_MODES,
  BODY_MODES,
  MAX_BODY,
  MAX_FOLDER,
  MAX_HEADERS,
  MAX_NAME,
  MAX_URL,
  MAX_VARIABLE_VALUE,
  VARIABLE_KINDS,
  VARIABLE_NAME,
  type ApiRequest,
  type ApiRequestSpec,
  type ApiSaveRequest,
  type ApiSaveVariable,
  type ApiVariable,
  type ApiVariableKind,
  type AuthConfig,
  type BodyMode,
  type KeyValue,
} from '../contract.ts'

// Append-only, like the service's own list.
const MIGRATIONS: string[] = [
  `CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    worktree_id TEXT,
    folder TEXT NOT NULL,
    name TEXT NOT NULL,
    method TEXT NOT NULL,
    spec TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX requests_project ON requests(project_id, worktree_id);
  CREATE TABLE variables (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (project_id, name)
  );`,
]

type RequestRow = { id: string; project_id: string; worktree_id: string | null; folder: string; name: string; method: string; spec: string; created_at: number; updated_at: number }
type VariableRow = { id: string; project_id: string; name: string; kind: ApiVariableKind; value: string; enabled: number; updated_at: number }

/** What a request sends, without its method, sealed as one value: the URL, headers, body, auth and overrides can all hold a credential. */
type SealedSpec = Omit<ApiRequestSpec, 'method'>

const EMPTY_SPEC: SealedSpec = { url: '', headers: [], bodyMode: 'none', body: '', auth: { mode: 'none' }, vars: {} }

/** A project variable with its value unsealed, for sending. A value that couldn't be unsealed is null. */
export type OpenVariable = { name: string; kind: ApiVariableKind; value: string | null }

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const str = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw badRequest('invalid_request', `${field} must be text.`)
  return value
}
const capped = (value: string, cap: number, field: string): string => {
  if (value.length > cap) throw badRequest('too_long', `${field} is longer than ${cap} characters.`)
  return value
}

function keyValues(value: unknown, field: string): KeyValue[] {
  if (!Array.isArray(value)) throw badRequest('invalid_request', `${field} must be a list.`)
  if (value.length > MAX_HEADERS) throw badRequest('too_long', `${field} has more than ${MAX_HEADERS} entries.`)
  return value.map((entry) => {
    if (!isObject(entry)) throw badRequest('invalid_request', `Each of ${field} needs a name, a value and whether it's on.`)
    return { name: capped(str(entry.name, field), MAX_URL, field), value: capped(str(entry.value, field), MAX_URL, field), enabled: entry.enabled !== false }
  })
}

function authOf(value: unknown): AuthConfig {
  if (!isObject(value) || !AUTH_MODES.includes(value.mode as AuthConfig['mode'])) throw badRequest('invalid_request', 'auth.mode is none, basic, bearer or apikey.')
  const field = (name: string) => capped(str(value[name] ?? '', `auth.${name}`), MAX_URL, `auth.${name}`)
  switch (value.mode as AuthConfig['mode']) {
    case 'basic':
      return { mode: 'basic', username: field('username'), password: field('password') }
    case 'bearer':
      return { mode: 'bearer', token: field('token') }
    case 'apikey':
      return { mode: 'apikey', key: field('key'), value: field('value'), placement: value.placement === 'query' ? 'query' : 'header' }
    case 'none':
      return { mode: 'none' }
  }
}

function varsOf(value: unknown): Record<string, string> {
  if (value === undefined) return {}
  if (!isObject(value)) throw badRequest('invalid_request', 'vars must map names to values.')
  const entries = Object.entries(value)
  if (entries.length > MAX_HEADERS) throw badRequest('too_long', `vars has more than ${MAX_HEADERS} entries.`)
  return Object.fromEntries(entries.map(([name, v]) => {
    if (!VARIABLE_NAME.test(name)) throw badRequest('invalid_request', `${name} isn't a variable name: use letters, digits, _ . and -.`)
    return [name, capped(str(v, `vars.${name}`), MAX_VARIABLE_VALUE, `vars.${name}`)]
  }))
}

/** A request's spec from a body, checked field by field. Oversized input is refused, never truncated. */
export function specInput(input: unknown): ApiRequestSpec {
  if (!isObject(input)) throw badRequest('invalid_request', 'Send the request as an object.')
  const method = str(input.method, 'method').trim().toUpperCase()
  if (!/^[A-Z]{1,16}$/.test(method)) throw badRequest('invalid_request', 'method must be a word such as GET or POST.')
  const bodyMode = (input.bodyMode ?? 'none') as BodyMode
  if (!BODY_MODES.includes(bodyMode)) throw badRequest('invalid_request', 'bodyMode is none, json, text or form.')
  return {
    method,
    url: capped(str(input.url, 'url'), MAX_URL, 'The URL'),
    headers: keyValues(input.headers ?? [], 'headers'),
    bodyMode,
    body: capped(str(input.body ?? '', 'body'), MAX_BODY, 'The body'),
    auth: authOf(input.auth ?? { mode: 'none' }),
    vars: varsOf(input.vars),
  }
}

/** A request to save from a body: its spec, a name, and where it's kept. A worktree request has no folder. */
export function saveRequestInput(input: unknown): ApiSaveRequest {
  const spec = specInput(input)
  const body = input as Record<string, unknown>
  const name = capped(str(body.name, 'name').trim(), MAX_NAME, 'The name')
  if (!name) throw badRequest('invalid_request', 'Give the request a name.')
  const scope = body.scope === 'worktree' ? 'worktree' : body.scope === 'project' ? 'project' : null
  if (!scope) throw badRequest('invalid_request', 'scope is worktree or project.')
  const folder = scope === 'project' ? capped(str(body.folder ?? '', 'folder').trim().replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/'), MAX_FOLDER, 'The folder') : ''
  return { ...spec, name, folder, scope }
}

export function saveVariableInput(input: unknown): ApiSaveVariable {
  if (!isObject(input)) throw badRequest('invalid_variable', 'Send the variable as an object.')
  const name = str(input.name, 'name').trim()
  if (!VARIABLE_NAME.test(name)) throw badRequest('invalid_variable', 'Name the variable with letters, digits, _ . and -.')
  capped(name, MAX_NAME, 'The name')
  const kind = input.kind as ApiVariableKind
  if (!VARIABLE_KINDS.includes(kind)) throw badRequest('invalid_variable', 'kind is value, secret or command.')
  return { name, kind, value: capped(str(input.value ?? '', 'value'), MAX_VARIABLE_VALUE, 'The value'), enabled: input.enabled !== false }
}

/**
 * The API tool's own SQLite file: requests kept with a worktree or in a project, and each project's
 * variables. Everything a request sends, and every variable's value, is encrypted under the data key.
 */
export class ApiStore {
  readonly db: Database
  readonly #key: string

  constructor(dataDir: string, key: string) {
    this.db = openDatabase(dataDir, 'api.sqlite', MIGRATIONS)
    this.#key = key
  }

  async #seal(value: string): Promise<string> {
    return value ? encryptSecret(value, this.#key) : ''
  }

  async #open(sealed: string): Promise<string | null> {
    return sealed ? decryptSecret(sealed, this.#key) : ''
  }

  async #request(row: RequestRow): Promise<ApiRequest> {
    const opened = await this.#open(row.spec)
    let spec = EMPTY_SPEC
    try {
      if (opened) spec = { ...EMPTY_SPEC, ...(JSON.parse(opened) as SealedSpec) }
    } catch {}
    return {
      id: row.id,
      projectId: row.project_id,
      worktreeId: row.worktree_id,
      folder: row.folder,
      name: row.name,
      method: row.method,
      ...spec,
      ...(opened === null ? { unreadable: true } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  async requests(projectId: string, worktreeId: string | null): Promise<ApiRequest[]> {
    const rows = worktreeId
      ? this.db.all<RequestRow>('SELECT * FROM requests WHERE project_id = ? AND worktree_id = ? ORDER BY name COLLATE NOCASE, name', projectId, worktreeId)
      : this.db.all<RequestRow>('SELECT * FROM requests WHERE project_id = ? AND worktree_id IS NULL ORDER BY folder, name COLLATE NOCASE, name', projectId)
    return Promise.all(rows.map((row) => this.#request(row)))
  }

  /** The request with this id that a worktree of the project can see: the project's, or the worktree's own. */
  async request(projectId: string, worktreeId: string, id: string): Promise<ApiRequest> {
    const row = this.#visible(projectId, worktreeId, id)
    if (!row) throw notFound('Request')
    return this.#request(row)
  }

  #visible(projectId: string, worktreeId: string, id: string): RequestRow | undefined {
    return this.db.get<RequestRow>('SELECT * FROM requests WHERE id = ? AND project_id = ? AND (worktree_id IS NULL OR worktree_id = ?)', id, projectId, worktreeId)
  }

  /** A project request by name, as `folder/name` or the bare name of one at the top. */
  async projectRequestNamed(projectId: string, path: string): Promise<ApiRequest | null> {
    const at = path.lastIndexOf('/')
    const folder = at < 0 ? '' : path.slice(0, at)
    const name = at < 0 ? path : path.slice(at + 1)
    const row = this.db.get<RequestRow>('SELECT * FROM requests WHERE project_id = ? AND worktree_id IS NULL AND folder = ? AND name = ?', projectId, folder, name)
      ?? (at < 0 ? this.db.get<RequestRow>('SELECT * FROM requests WHERE project_id = ? AND worktree_id IS NULL AND name = ? ORDER BY folder LIMIT 1', projectId, name) : undefined)
    return row ? this.#request(row) : null
  }

  async #sealSpec(input: ApiSaveRequest): Promise<string> {
    const { url, headers, bodyMode, body, auth, vars } = input
    return this.#seal(JSON.stringify({ url, headers, bodyMode, body, auth, vars } satisfies SealedSpec))
  }

  async create(projectId: string, worktreeId: string, input: ApiSaveRequest): Promise<ApiRequest> {
    const id = randomUUID()
    const now = Date.now()
    const spec = await this.#sealSpec(input)
    this.db.run(
      'INSERT INTO requests (id, project_id, worktree_id, folder, name, method, spec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, projectId, input.scope === 'worktree' ? worktreeId : null, input.folder, input.name, input.method, spec, now, now,
    )
    return this.request(projectId, worktreeId, id)
  }

  /** Overwrites the request, which may move between the worktree and the project. */
  async update(projectId: string, worktreeId: string, id: string, input: ApiSaveRequest): Promise<ApiRequest> {
    if (!this.#visible(projectId, worktreeId, id)) throw notFound('Request')
    const spec = await this.#sealSpec(input)
    this.db.run(
      'UPDATE requests SET worktree_id = ?, folder = ?, name = ?, method = ?, spec = ?, updated_at = ? WHERE id = ?',
      input.scope === 'worktree' ? worktreeId : null, input.folder, input.name, input.method, spec, Date.now(), id,
    )
    return this.request(projectId, worktreeId, id)
  }

  delete(projectId: string, worktreeId: string, id: string): void {
    if (!this.#visible(projectId, worktreeId, id)) throw notFound('Request')
    this.db.run('DELETE FROM requests WHERE id = ?', id)
  }

  /** The project's folders that have a request in them, for the save dialog to suggest. */
  folders(projectId: string): string[] {
    return this.db.all<{ folder: string }>("SELECT DISTINCT folder FROM requests WHERE project_id = ? AND worktree_id IS NULL AND folder != '' ORDER BY folder", projectId).map((r) => r.folder)
  }

  #variable(row: VariableRow, value: string | null): ApiVariable {
    const secret = row.kind === 'secret'
    return { id: row.id, name: row.name, kind: row.kind, value: secret ? '' : value ?? '', hasValue: row.value !== '', enabled: row.enabled === 1, updatedAt: row.updated_at }
  }

  /** The project's variables. A secret's value never leaves the service, so it reads as ''. */
  async variables(projectId: string): Promise<ApiVariable[]> {
    const rows = this.db.all<VariableRow>('SELECT * FROM variables WHERE project_id = ? ORDER BY name COLLATE NOCASE, name', projectId)
    return Promise.all(rows.map(async (row) => this.#variable(row, row.kind === 'secret' ? '' : await this.#open(row.value))))
  }

  /** The project's enabled variables with `names`, unsealed. */
  async openVariables(projectId: string, names: ReadonlySet<string>): Promise<OpenVariable[]> {
    const rows = this.db.all<VariableRow>('SELECT * FROM variables WHERE project_id = ? AND enabled = 1', projectId).filter((row) => names.has(row.name))
    return Promise.all(rows.map(async (row) => ({ name: row.name, kind: row.kind, value: await this.#open(row.value) })))
  }

  /** Saves a new variable, or with `id` replaces that one. A secret saved with a blank value keeps the one it had. */
  async saveVariable(projectId: string, id: string | null, input: ApiSaveVariable): Promise<ApiVariable> {
    const existing = id ? this.db.get<VariableRow>('SELECT * FROM variables WHERE id = ? AND project_id = ?', id, projectId) : undefined
    if (id && !existing) throw notFound('Variable')
    const clash = this.db.get<{ id: string }>('SELECT id FROM variables WHERE project_id = ? AND name = ?', projectId, input.name)
    if (clash && clash.id !== id) throw conflict('variable_exists', `This project already has a variable called ${input.name}.`)
    const keep = existing && input.kind === 'secret' && existing.kind === 'secret' && !input.value
    const value = keep ? existing.value : await this.#seal(input.value)
    const now = Date.now()
    const rowId = existing?.id ?? randomUUID()
    if (existing) {
      this.db.run('UPDATE variables SET name = ?, kind = ?, value = ?, enabled = ?, updated_at = ? WHERE id = ?', input.name, input.kind, value, input.enabled ? 1 : 0, now, rowId)
    } else {
      this.db.run(
        'INSERT INTO variables (id, project_id, name, kind, value, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        rowId, projectId, input.name, input.kind, value, input.enabled ? 1 : 0, now, now,
      )
    }
    const row = this.db.get<VariableRow>('SELECT * FROM variables WHERE id = ?', rowId)!
    return this.#variable(row, input.kind === 'secret' ? '' : input.value)
  }

  deleteVariable(projectId: string, id: string): void {
    if (!this.db.get('SELECT id FROM variables WHERE id = ? AND project_id = ?', id, projectId)) throw notFound('Variable')
    this.db.run('DELETE FROM variables WHERE id = ?', id)
  }

  forgetWorktree(worktreeId: string): void {
    this.db.run('DELETE FROM requests WHERE worktree_id = ?', worktreeId)
  }

  forgetProject(projectId: string): void {
    this.db.run('DELETE FROM requests WHERE project_id = ?', projectId)
    this.db.run('DELETE FROM variables WHERE project_id = ?', projectId)
  }

  close(): void {
    this.db.close()
  }
}
