import { constants, type Stats } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { badRequest, HttpError, notFound } from '@gouda/server/http.ts'
import { isSensitivePath } from '@gouda/server/sensitive-paths.ts'
import { MAX_LOCAL_FILE_BYTES, type LocalFile } from '../contract/editor.ts'
import { imageType, MAX_IMAGE_BYTES } from '../contract/image.ts'
import { imageTooLarge, previewType } from './image.ts'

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
}

/** A worktree's id and real folder, for telling which one holds a file. */
export type WorktreeRoot = { id: string; path: string }

type Where = { home: string; dataDir: string; roots: WorktreeRoot[] }

type Opened = { path: string; realPath: string; handle: FileHandle; stats: Stats }

/**
 * Opens a regular file by absolute path, `~/` meaning `home`, after following symlinks. Refuses credential
 * locations, folders, devices and sockets.
 */
async function openLocal(asked: string, { home, dataDir, roots }: Where): Promise<Opened> {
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
    return { path, realPath, handle, stats }
  } catch (error) {
    await handle.close()
    throw error
  }
}

/**
 * Reads a regular text file by absolute path as `openLocal` does, refusing binary or non-UTF-8 text and anything
 * over `MAX_LOCAL_FILE_BYTES`. An image the peek can show comes back with its type and no text, its bytes read by
 * `readLocalImage`. The deepest root holding the real path is the file's worktree.
 */
export async function readLocalFile(asked: string, where: Where): Promise<LocalFile> {
  const { path, realPath, handle, stats } = await openLocal(asked, where)
  try {
    const root = where.roots
      .filter((r) => realPath === r.path || realPath.startsWith(r.path + sep))
      .sort((a, b) => b.path.length - a.path.length)[0]
    const found = {
      path,
      realPath,
      mtime: stats.mtimeMs,
      inWorktree: root?.id ?? null,
      ...(root && { relativePath: relative(root.path, realPath) }),
    }
    const image = imageType(path)
    if (image) {
      if (stats.size > MAX_IMAGE_BYTES) throw imageTooLarge()
      return { ...found, text: '', size: stats.size, image }
    }
    if (stats.size > MAX_LOCAL_FILE_BYTES) throw tooLarge()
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
    return { ...found, text, size: length }
  } finally {
    await handle.close()
  }
}

/** An image's type and bytes by absolute path, opened as `openLocal` does and refused over `MAX_IMAGE_BYTES`. */
export async function readLocalImage(asked: string, where: Where): Promise<{ type: string; bytes: Uint8Array<ArrayBuffer> }> {
  const type = previewType(asked)
  const { handle, stats } = await openLocal(asked, where)
  try {
    if (stats.size > MAX_IMAGE_BYTES) throw imageTooLarge()
    const bytes = await handle.readFile()
    if (bytes.byteLength > MAX_IMAGE_BYTES) throw imageTooLarge()
    return { type, bytes }
  } finally {
    await handle.close()
  }
}
