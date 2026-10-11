import { constants, type Stats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { badRequest, HttpError, notFound } from '@gouda/server/http.ts'
import { isSensitivePath } from '@gouda/server/sensitive-paths.ts'
import { MAX_LOCAL_FILE_BYTES, type LocalFile } from '../contract/editor.ts'

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const tooLarge = () => new HttpError(422, 'file_too_large', 'This file is over 1 MiB, too large to show.')
const notText = () => new HttpError(422, 'unsupported_text', 'This file is binary or not UTF-8 text.')

export const sensitive = () => new HttpError(403, 'sensitive_path', "Gouda doesn't show files from credential folders like ~/.ssh.")

const failure = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return notFound('File')
  if (code === 'EACCES' || code === 'EPERM') return new HttpError(403, 'unreadable', "You don't have permission to read this file.")
  return error
}

const regular = (stats: Stats) => {
  if (stats.isDirectory()) throw new HttpError(422, 'not_a_file', 'This is a folder, not a file.')
  if (!stats.isFile()) throw new HttpError(422, 'not_a_file', "This isn't a regular file.")
  if (stats.size > MAX_LOCAL_FILE_BYTES) throw tooLarge()
}

/** A worktree's id and real folder, for telling which one holds a file. */
export type WorktreeRoot = { id: string; path: string }

/**
 * Reads a regular text file by absolute path, `~/` meaning `home`, after following symlinks. Refuses
 * credential locations, folders, devices, sockets, binary or non-UTF-8 text and anything over
 * `MAX_LOCAL_FILE_BYTES`. The deepest root holding the real path is the file's worktree.
 */
export async function readLocalFile(asked: string, where: { home: string; dataDir: string; roots: WorktreeRoot[] }): Promise<LocalFile> {
  const { home, dataDir, roots } = where
  const path = asked.startsWith('~/') ? join(home, asked.slice(2)) : asked
  if (!isAbsolute(path)) throw badRequest('invalid_path', 'Give the file as an absolute path.')
  const realPath = await realpath(path).catch((error) => {
    throw failure(error)
  })
  const resolved = await lstat(realPath).catch((error) => {
    throw failure(error)
  })
  if (isSensitivePath(realPath, { home, dataDir, roots: roots.map((r) => r.path) })) throw sensitive()
  // Without O_NONBLOCK, opening a pipe would wait for a writer; what was opened is checked after. A path swapped
  // for a symlink since it was resolved fails with ELOOP under O_NOFOLLOW.
  const handle = await open(realPath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch((error) => {
    throw (error as NodeJS.ErrnoException).code === 'ELOOP' ? sensitive() : failure(error)
  })
  try {
    const stats = await handle.stat()
    regular(stats)
    // A path swapped between the check and the open could lead anywhere, so only the file checked is read.
    if (stats.dev !== resolved.dev || stats.ino !== resolved.ino) throw sensitive()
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
