import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { relative } from 'node:path'
import { badRequest, HttpError, notFound } from '@gouda/server/http.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import type { Terminals } from '@gouda/plugin-terminal/server/terminals.ts'
import type { EditorEntry, EditorFile, EditorFiles, EditorListing, EditorSaved, EditorWrite, LocalFile } from '../contract/editor.ts'
import type { WorkingLine } from '../contract/markers.ts'
import type { SearchQuery, SearchResult } from '../contract/search.ts'
import { resolveInRoot } from './confine.ts'
import { previewType, readImage } from './image.ts'
import { readLocalFile } from './local-file.ts'
import { lineMarkers, uncommittedMarkers, workingLine, type LineMarkerProvider } from './markers.ts'
import { ripgrepArgs, runRipgrep, SearchFailure } from './search.ts'

export type { LineMarkerProvider } from './markers.ts'

/** `$1` is the file, so its path never passes through the shell's parser. */
const EDITOR_COMMAND = 'exec ${EDITOR:-${VISUAL:-vi}} "$1"'
const SHA = /^[0-9a-f]{40}$/i
const HIDDEN = new Set(['.git', 'node_modules'])
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const outside = () => new HttpError(403, 'path_outside', 'That path is outside the worktree.')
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

const SEARCH_STATUS = { invalid_query: 400, cancelled: 409, timeout: 504, search_failed: 500 } as const

export type EditorPluginOptions = {
  /** Gutter marker sources beyond the built-in uncommitted lines. */
  markers?: LineMarkerProvider[]
  /** The ripgrep binary, `@vscode/ripgrep`'s by default. Tests swap in one that hangs. */
  ripgrep?: string
  searchTimeoutMs?: number
  /** Where `$EDITOR` runs, from the terminal plugin. */
  terminals?: () => Pick<Terminals, 'create'> | null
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
        const abs = resolveInRoot(worktree.path, path ?? '')
        if (!abs) throw outside()
        return { worktree, abs }
      }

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
        const { abs } = confine(c.req.param('id'), c.req.query('path'))
        const bytes = await readFile(abs).catch((error) => {
          throw missing(error) ? notFound('File') : error
        })
        return c.json({ text: decode(bytes) } satisfies EditorFile)
      })

      app.get('/v1/worktrees/:id/editor/local-file', async (c) => {
        const { projectId } = ctx.worktrees.get(c.req.param('id'))
        const roots = await Promise.all(ctx.worktrees.list(projectId).map(async (w) => ({ id: w.id, path: await realpath(w.path).catch(() => '') })))
        const file = await readLocalFile(c.req.query('path') ?? '', ctx.env.HOME || homedir(), roots.filter((r) => r.path))
        return c.json(file satisfies LocalFile)
      })

      app.get('/v1/worktrees/:id/editor/image', async (c) => {
        const type = previewType(c.req.query('path') ?? '')
        const { abs } = confine(c.req.param('id'), c.req.query('path'))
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
          const { worktree, abs } = confine(c.req.param('id'), c.req.query('path'))
          return { worktree, abs, path: relative(worktree.path, abs) }
        }
        return c.json(await lineMarkers(providers, resolve, revision))
      })

      app.get('/v1/worktrees/:id/editor/working-line', async (c) => {
        const line = Number(c.req.query('line'))
        const from = c.req.query('from') ?? ''
        if (!Number.isInteger(line) || line < 1) throw badRequest('invalid_line', 'Say which line, counting from 1.')
        if (from !== 'index' && !SHA.test(from)) throw badRequest('invalid_from', 'Say which commit the line is numbered at, or the index.')
        const { worktree, abs } = confine(c.req.param('id'), c.req.query('path'))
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
        if (body.content.includes('\0') || !body.content.isWellFormed()) throw notTextToSave()
        await writeFile(abs, body.content, 'utf8').catch((error) => {
          throw missing(error) ? notFound('File') : error
        })
        void ctx.gitStatus.refresh(worktree, { force: true })
        return c.json({ revision: createHash('sha256').update(body.content, 'utf8').digest('hex') } satisfies EditorSaved)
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
