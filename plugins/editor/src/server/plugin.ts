import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative } from 'node:path'
import { badRequest, conflict, HttpError, notFound } from '@gouda/server/http.ts'
import { isSensitivePath } from '@gouda/server/sensitive-paths.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { Terminals } from '@gouda/plugin-terminal/server/terminals.ts'
import type { EditorCreate, EditorCreated, EditorEntry, EditorFile, EditorFiles, EditorListing, EditorRename, EditorSaved, EditorWrite, LocalFile } from '../contract/editor.ts'
import type { WorkingLine } from '../contract/markers.ts'
import type { SearchQuery, SearchResult } from '../contract/search.ts'
import { insideGit, realLocation, resolveInRoot } from './confine.ts'
import { previewType, readImage } from './image.ts'
import { readLocalFile, readLocalImage, sensitive } from './local-file.ts'
import { lineMarkers, uncommittedMarkers, workingLine, type LineMarkerProvider } from './markers.ts'
import { ripgrepArgs, runRipgrep, SearchFailure } from './search.ts'
import { systemTrash, type Trash } from './trash.ts'

export type { LineMarkerProvider } from './markers.ts'
export type { Trash } from './trash.ts'

/** `$1` is the file, so its path never passes through the shell's parser. */
const EDITOR_COMMAND = 'exec ${EDITOR:-${VISUAL:-vi}} "$1"'
const SHA = /^[0-9a-f]{40}$/i
const HIDDEN = new Set(['.git', 'node_modules'])
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const outside = () => new HttpError(403, 'path_outside', 'That path is outside the worktree.')
const absolute = () => new HttpError(403, 'path_outside', 'Paths are relative to the worktree.')
const notTextToSave = () => new HttpError(422, 'unsupported_text', 'This file is not UTF-8 text.')
const notTextToOpen = () => new HttpError(422, 'unsupported_text', "This file is binary or not UTF-8 text, so the Editor won't open it.")

const decode = (bytes: Uint8Array): string => {
  let text: string
  try {
    text = decoder.decode(bytes)
  } catch {
    throw notTextToOpen()
  }
  if (text.includes('\0')) throw notTextToOpen()
  return text
}

const missing = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR'
}

const invalidName = (message: string) => new HttpError(400, 'invalid_name', message)
const protectedPath = (message: string) => new HttpError(403, 'protected_path', message)
const inGit = () => protectedPath("Gouda won't change anything in .git.")

/** What a route that makes, renames or deletes may touch: a path of real names, short of the worktree itself and `.git`. */
const entryPath = (path: unknown): string => {
  if (path === '') throw protectedPath("Gouda won't change the worktree's own folder.")
  if (typeof path !== 'string') throw invalidName('No path given.')
  if (isAbsolute(path)) throw absolute()
  const names = path.split('/')
  if (names.includes('')) throw invalidName("A name can't be empty.")
  if (names.some((name) => name === '.' || name === '..')) throw invalidName("A name can't be . or ..")
  if (path.includes('\0')) throw invalidName("A name can't hold a NUL character.")
  if (names.some((name) => name.toLowerCase() === '.git')) throw inGit()
  return path
}

/** A rename's new name: one name, so nothing moves to another folder. */
const newName = (name: unknown): string => {
  if (typeof name !== 'string' || !name) throw invalidName('Give it a name.')
  if (name.includes('/')) throw invalidName("A name can't hold a slash.")
  return entryPath(name)
}

const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))

const errnoOf = (error: unknown) => (error as NodeJS.ErrnoException).code

/** The first thing on the way to `path`, under `root`, that isn't a folder. */
const fileInTheWay = async (root: string, path: string) => {
  const names = path.split('/')
  for (let end = 1; end < names.length; end++) {
    const at = names.slice(0, end).join('/')
    const stats = await lstat(join(root, at)).catch(() => null)
    if (!stats) return null
    if (!stats.isDirectory()) return at
  }
  return null
}

/** A folder on the way to `path` can't be made. */
const blocked = (root: string, path: string) => async (error: unknown) => {
  const code = errnoOf(error)
  if (code !== 'EEXIST' && code !== 'ENOTDIR') throw error
  throw new HttpError(409, 'exists', `There's a file where a folder is needed: ${(await fileInTheWay(root, path)) ?? path}`)
}

/** `path` itself can't be made. */
const taken = (root: string, path: string) => (error: unknown) => {
  if (errnoOf(error) === 'EEXIST') throw new HttpError(409, 'exists', `${path} already exists.`)
  return blocked(root, path)(error)
}

const SEARCH_STATUS = { invalid_query: 400, cancelled: 409, timeout: 504, search_failed: 500 } as const

export type EditorPluginOptions = {
  /** Gutter marker sources beyond the built-in uncommitted lines. */
  markers?: LineMarkerProvider[]
  /** The ripgrep binary, `@vscode/ripgrep`'s by default. Tests swap in one that hangs. */
  ripgrep?: string
  searchTimeoutMs?: number
  /** Where `$EDITOR` runs, from the terminal plugin. */
  terminals?: () => Pick<Terminals, 'create'> | null
  /** Where a delete sends things, the macOS Trash by default. Tests record the calls instead. */
  trash?: Trash
}

export function editorPlugin(options: EditorPluginOptions = {}): ServerPlugin {
  return {
    id: 'editor',
    init(ctx) {
      const { app } = ctx
      const providers = [uncommittedMarkers(ctx.git), ...(options.markers ?? [])]
      const confine = (id: string, path: string | undefined) => {
        const worktree = ctx.worktrees.get(id)
        if (!existsSync(worktree.path)) throw new HttpError(404, 'worktree_missing', "Can't find this worktree's files.")
        if (path && isAbsolute(path)) throw absolute()
        const abs = resolveInRoot(worktree.path, path ?? '')
        if (!abs) throw outside()
        return { worktree, abs }
      }
      const home = () => ctx.env.HOME || homedir()
      /** A confined file a route shows, refusing credential locations for when home itself is the project. */
      const shown = (id: string, path: string | undefined) => {
        const confined = confine(id, path)
        if (isSensitivePath(realLocation(confined.abs), { home: home(), dataDir: ctx.dataDir, roots: [confined.worktree.path] })) throw sensitive()
        return confined
      }
      const changeable = (id: string) => {
        const worktree = ctx.worktrees.get(id)
        if (worktree.archivedAt != null || worktree.provisioning) throw conflict('worktree_unavailable', 'That worktree is archived or still being created.')
      }
      /**
       * An entry a route makes, renames or deletes. Its folder is confined rather than the entry, so a
       * symlink is changed itself wherever it leads, and a folder that's really `.git` is refused.
       */
      const entryAt = (id: string, wanted: unknown) => {
        changeable(id)
        const path = entryPath(wanted)
        const parent = parentOf(path)
        const { worktree, abs: dir } = confine(id, parent)
        if (insideGit(worktree.path, dir)) throw inGit()
        return { worktree, path, parent, dir, abs: join(dir, basename(path)) }
      }
      const trash = options.trash ?? systemTrash

      app.get('/v1/worktrees/:id/editor/list', async (c) => {
        const { abs } = confine(c.req.param('id'), c.req.query('path'))
        const dirents = await readdir(abs, { withFileTypes: true }).catch((error) => {
          throw missing(error) ? notFound('Folder') : error
        })
        const entries = dirents
          .filter((d) => !HIDDEN.has(d.name))
          .map((d): EditorEntry => ({ name: d.name, dir: d.isDirectory() }))
          .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
        return c.json({ entries } satisfies EditorListing)
      })

      app.get('/v1/worktrees/:id/editor/files', async (c) => {
        const { worktree } = confine(c.req.param('id'), '')
        const out = await ctx.git.run(worktree.path, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { timeoutMs: 10_000 }).catch(() => {
          throw new HttpError(500, 'files_failed', "Couldn't list this worktree's files.")
        })
        return c.json({ files: [...new Set(out.split('\0').filter(Boolean))] } satisfies EditorFiles)
      })

      app.get('/v1/worktrees/:id/editor/read', async (c) => {
        const { abs } = shown(c.req.param('id'), c.req.query('path'))
        const bytes = await readFile(abs).catch((error) => {
          throw missing(error) ? notFound('File') : error
        })
        return c.json({ text: decode(bytes) } satisfies EditorFile)
      })

      /** Where a local file is read from for worktree `id`: home, Gouda's data folder and its project's worktrees. */
      const localWhere = async (id: string) => {
        const { projectId } = ctx.worktrees.get(id)
        const roots = await Promise.all(ctx.worktrees.list(projectId).map(async (w) => ({ id: w.id, path: await realpath(w.path).catch(() => '') })))
        return { home: home(), dataDir: ctx.dataDir, roots: roots.filter((r) => r.path) }
      }

      app.get('/v1/worktrees/:id/editor/local-file', async (c) => {
        const file = await readLocalFile(c.req.query('path') ?? '', await localWhere(c.req.param('id')))
        return c.json(file satisfies LocalFile)
      })

      app.get('/v1/worktrees/:id/editor/local-image', async (c) => {
        const { type, bytes } = await readLocalImage(c.req.query('path') ?? '', await localWhere(c.req.param('id')))
        return c.body(bytes, 200, { 'content-type': type, 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' })
      })

      app.get('/v1/worktrees/:id/editor/image', async (c) => {
        const type = previewType(c.req.query('path') ?? '')
        const { abs } = shown(c.req.param('id'), c.req.query('path'))
        return c.body(await readImage(abs), 200, {
          'content-type': type,
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-store',
        })
      })

      app.get('/v1/worktrees/:id/editor/line-markers', async (c) => {
        const revision = c.req.query('revision') ?? ''
        if (!/^[a-f0-9]{64}$/.test(revision)) throw badRequest('invalid_revision', 'Line markers need the sha256 of the text they are for.')
        const resolve = () => {
          const { worktree, abs } = shown(c.req.param('id'), c.req.query('path'))
          return { worktree, abs, path: relative(worktree.path, abs) }
        }
        return c.json(await lineMarkers(providers, resolve, revision))
      })

      app.get('/v1/worktrees/:id/editor/working-line', async (c) => {
        const line = Number(c.req.query('line'))
        const from = c.req.query('from') ?? ''
        if (!Number.isInteger(line) || line < 1) throw badRequest('invalid_line', 'Say which line, counting from 1.')
        if (from !== 'index' && !SHA.test(from)) throw badRequest('invalid_from', 'Say which commit the line is numbered at, or the index.')
        const { worktree, abs } = shown(c.req.param('id'), c.req.query('path'))
        return c.json({ line: await workingLine(ctx.git, worktree, relative(worktree.path, abs), line, from) } satisfies WorkingLine)
      })

      app.post('/v1/worktrees/:id/editor/terminal', async (c) => {
        const body = (await c.req.json().catch(() => null)) as { path?: unknown } | null
        if (typeof body?.path !== 'string' || !body.path) throw badRequest('invalid_path', 'Say which file to edit.')
        const { worktree, abs } = confine(c.req.param('id'), body.path)
        const terminals = options.terminals?.()
        if (!terminals) throw new HttpError(503, 'terminals_unavailable', "Terminals aren't available.")
        const title = `Editing ${relative(worktree.path, abs)}`
        return c.json(terminals.create(worktree.id, worktree.path, { command: EDITOR_COMMAND, args: [abs], title, unlisted: true }), 201)
      })

      app.put('/v1/worktrees/:id/editor/file', async (c) => {
        const body = (await c.req.json().catch(() => null)) as Partial<EditorWrite> | null
        if (typeof body?.path !== 'string' || !body.path || typeof body.content !== 'string') {
          throw badRequest('invalid_write', 'A write needs a path and its content.')
        }
        const { worktree, abs } = confine(c.req.param('id'), body.path)
        if (insideGit(worktree.path, abs)) throw inGit()
        if (body.content.includes('\0') || !body.content.isWellFormed()) throw notTextToSave()
        // Opened for update so a write never creates the file: a save that lands after a delete or rename leaves it gone.
        const file = await open(abs, 'r+').catch((error) => {
          throw missing(error) ? notFound('File') : error
        })
        try {
          await file.truncate(0)
          await file.writeFile(body.content, 'utf8')
        } finally {
          await file.close()
        }
        void ctx.gitStatus.refresh(worktree, { force: true })
        return c.json({ revision: createHash('sha256').update(body.content, 'utf8').digest('hex') } satisfies EditorSaved)
      })

      const create = async (id: string, wanted: unknown, make: (abs: string, fail: (error: unknown) => Promise<never>) => Promise<unknown>) => {
        const { worktree, path, dir, abs } = entryAt(id, wanted)
        await mkdir(dir, { recursive: true }).catch(blocked(worktree.path, path))
        await make(abs, taken(worktree.path, path))
        void ctx.gitStatus.refresh(worktree, { force: true })
        return { path } satisfies EditorCreated
      }

      app.post('/v1/worktrees/:id/editor/file', async (c) => {
        const body = (await c.req.json().catch(() => null)) as Partial<EditorCreate> | null
        return c.json(await create(c.req.param('id'), body?.path, (abs, fail) => writeFile(abs, '', { flag: 'wx' }).catch(fail)), 201)
      })

      app.post('/v1/worktrees/:id/editor/folder', async (c) => {
        const body = (await c.req.json().catch(() => null)) as Partial<EditorCreate> | null
        return c.json(await create(c.req.param('id'), body?.path, (abs, fail) => mkdir(abs).catch(fail)), 201)
      })

      app.delete('/v1/worktrees/:id/editor/entry', async (c) => {
        const { worktree, path, abs } = entryAt(c.req.param('id'), c.req.query('path'))
        await lstat(abs).catch((error) => {
          throw missing(error) ? notFound('File') : error
        })
        await trash(abs).catch((error: unknown) => {
          throw new HttpError(500, 'trash_failed', `Couldn't move ${path} to the Trash: ${(error as Error).message}`)
        })
        void ctx.gitStatus.refresh(worktree, { force: true })
        return c.body(null, 204)
      })

      app.post('/v1/worktrees/:id/editor/rename', async (c) => {
        const body = (await c.req.json().catch(() => null)) as Partial<EditorRename> | null
        const name = newName(body?.name)
        const { worktree, parent, dir, abs: from } = entryAt(c.req.param('id'), body?.path)
        const to = join(dir, name)
        const source = await lstat(from).catch((error) => {
          throw missing(error) ? notFound('File or folder') : error
        })
        // The same entry under another case, on a disk that ignores case, is no clobber.
        const target = await lstat(to).catch(() => null)
        if (target && (target.ino !== source.ino || target.dev !== source.dev)) throw new HttpError(409, 'exists', `${name} already exists.`)
        await rename(from, to)
        void ctx.gitStatus.refresh(worktree, { force: true })
        return c.json({ path: parent ? `${parent}/${name}` : name } satisfies EditorCreated)
      })

      app.post('/v1/worktrees/:id/editor/search', async (c) => {
        const body = (await c.req.json().catch(() => null)) as Partial<SearchQuery> | null
        if (typeof body?.query !== 'string') throw badRequest('invalid_search', 'A search needs a query.')
        const { abs } = confine(c.req.param('id'), '')
        if (!body.query.trim()) return c.json({ files: [], truncated: false } satisfies SearchResult)
        try {
          const result = await runRipgrep(abs, ripgrepArgs(body.query, body.opts), {
            signal: c.req.raw.signal,
            executable: options.ripgrep,
            timeoutMs: options.searchTimeoutMs,
          })
          return c.json(result satisfies SearchResult)
        } catch (error) {
          if (error instanceof SearchFailure) throw new HttpError(SEARCH_STATUS[error.code], error.code, error.message)
          throw error
        }
      })
    },
  }
}
