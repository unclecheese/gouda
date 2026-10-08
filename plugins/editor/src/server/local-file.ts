import type { Stats } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { badRequest, HttpError, notFound } from '@gouda/server/http.ts'
import { MAX_LOCAL_FILE_BYTES, type LocalFile } from '../contract/editor.ts'

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const tooLarge = () => new HttpError(422, 'file_too_large', 'This file is over 1 MiB, too large to show.')
const notText = () => new HttpError(422, 'unsupported_text', 'This file is binary or not UTF-8 text.')

const failure = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return notFound('File')
  if (code === 'EACCES' || code === 'EPERM') return new HttpError(403, 'unreadable', "You don't have permission to read this file.")
  return error
}

/** Checked before opening as well as after, since opening a pipe would wait for a writer. */
const regular = (stats: Stats) => {
  if (stats.isDirectory()) throw new HttpError(422, 'not_a_file', 'This is a folder, not a file.')
  if (!stats.isFile()) throw new HttpError(422, 'not_a_file', "This isn't a regular file.")
  if (stats.size > MAX_LOCAL_FILE_BYTES) throw tooLarge()
}

/** A worktree's id and real folder, for telling which one holds a file. */
export type WorktreeRoot = { id: string; path: string }

/**
 * Reads a regular text file by absolute path, `~/` meaning `home`, after following symlinks. Refuses
 * folders, devices, sockets, binary or non-UTF-8 text and anything over `MAX_LOCAL_FILE_BYTES`. The
 * deepest root holding the real path is the file's worktree.
 */
export async function readLocalFile(asked: string, home: string, roots: WorktreeRoot[]): Promise<LocalFile> {
  const path = asked.startsWith('~/') ? join(home, asked.slice(2)) : asked
  if (!isAbsolute(path)) throw badRequest('invalid_path', 'Give the file as an absolute path.')
  const realPath = await realpath(path).catch((error) => {
    throw failure(error)
  })
  regular(await stat(realPath).catch((error) => {
    throw failure(error)
  }))
  const handle = await open(realPath, 'r').catch((error) => {
    throw failure(error)
  })
  try {
    const stats = await handle.stat()
    regular(stats)
    const bytes = new Uint8Array(MAX_LOCAL_FILE_BYTES + 1)
    let length = 0
    for (;;) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length)
      if (!bytesRead) break
      length += bytesRead
      if (length > MAX_LOCAL_FILE_BYTES) throw tooLarge()
    }
    let text: string
    try {
      text = decoder.decode(bytes.subarray(0, length))
    } catch {
      throw notText()
    }
    if (text.includes('\0')) throw notText()
    const root = roots
      .filter((r) => realPath === r.path || realPath.startsWith(r.path + sep))
      .sort((a, b) => b.path.length - a.path.length)[0]
    return {
      path,
      realPath,
      text,
      size: length,
      mtime: stats.mtimeMs,
      inWorktree: root?.id ?? null,
      ...(root && { relativePath: relative(root.path, realPath) }),
    }
  } finally {
    await handle.close()
  }
}
