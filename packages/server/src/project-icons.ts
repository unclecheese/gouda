import { open, readdir, readFile, stat } from 'node:fs/promises'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { iconMime, imageSize, looksLikeIcon, pickIcon, type IconCandidate } from '@gouda/core/icons.ts'
import { badRequest } from './http.ts'
import { isSensitivePath } from './sensitive-paths.ts'

const MAX_DEPTH = 7
const MAX_ENTRIES = 25_000
const MAX_ICON_BYTES = 1024 * 1024
const HEADER_BYTES = 64 * 1024
const SKIP = new Set(['node_modules', 'vendor', 'tmp', 'log', 'logs', 'dist', 'target', 'coverage', 'Pods', 'DerivedData', '__pycache__', 'venv'])

/** Looks through the repo for the best app icon or favicon. Repo-relative, or null. */
export async function findIcon(repoPath: string): Promise<string | null> {
  const candidates: IconCandidate[] = []
  let entries = 0
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || entries > MAX_ENTRIES) return
    const children = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const child of children) {
      if (++entries > MAX_ENTRIES) return
      if (child.name.startsWith('.')) continue
      const full = join(dir, child.name)
      if (child.isDirectory()) {
        if (!SKIP.has(child.name)) await walk(full, depth + 1)
        continue
      }
      const path = relative(repoPath, full)
      if (!child.isFile() || !looksLikeIcon(path)) continue
      const size = await headerSize(full)
      if (size) candidates.push({ path, size })
    }
  }
  await walk(repoPath, 1)
  return pickIcon(candidates)
}

async function headerSize(file: string) {
  const info = await stat(file).catch(() => null)
  if (!info || info.size === 0 || info.size > MAX_ICON_BYTES) return null
  const handle = await open(file, 'r').catch(() => null)
  if (!handle) return null
  try {
    const buffer = Buffer.alloc(Math.min(info.size, HEADER_BYTES))
    await handle.read(buffer, 0, buffer.length, 0)
    return imageSize(file, buffer)
  } finally {
    await handle.close()
  }
}

/** Normalises a user-entered icon path, refusing anything that isn't a showable image inside the repo. */
export function validIconPath(repoPath: string, input: string): string {
  const invalid = (message: string) => badRequest('invalid_icon', message)
  const trimmed = input.trim()
  if (!trimmed) throw invalid('Give a path to an image in the repo, relative to its root.')
  if (isAbsolute(trimmed)) throw invalid('Use a path relative to the repo root.')
  const root = realpathSync(repoPath)
  let full: string
  try {
    full = realpathSync(resolve(root, trimmed))
  } catch {
    throw invalid(`${trimmed} doesn't exist in the repo.`)
  }
  const path = relative(root, full)
  if (!path || path.startsWith('..') || isAbsolute(path)) throw invalid('The icon has to be inside the repo.')
  if (!iconMime(path)) throw invalid('Use a PNG, SVG, ICO, GIF, WebP or JPEG image.')
  const info = statSync(full)
  if (!info.isFile()) throw invalid(`${path} isn't a file.`)
  if (info.size > MAX_ICON_BYTES) throw invalid('The icon has to be under 1 MB.')
  return path
}

/** Where the icon really is, or null when it's gone or a symlink leads out of the repo. */
const realIcon = (repoPath: string, iconPath: string) => {
  try {
    const root = realpathSync(repoPath)
    const full = realpathSync(resolve(root, iconPath))
    const path = relative(root, full)
    return path && !path.startsWith('..') && !isAbsolute(path) ? full : null
  } catch {
    return null
  }
}

/**
 * The icon as a data URL, or null when it's gone, unreadable, led out of the repo by a symlink or in a
 * credential location. It's found again on every read, since a checkout can change what the path is.
 */
export async function iconDataUrl(repoPath: string, iconPath: string, where: { home: string; dataDir: string }): Promise<string | null> {
  const mime = iconMime(iconPath)
  if (!mime) return null
  const full = realIcon(repoPath, iconPath)
  if (!full || isSensitivePath(full, { ...where, roots: [repoPath] })) return null
  const bytes = await readFile(full).catch(() => null)
  if (!bytes || bytes.length > MAX_ICON_BYTES) return null
  return `data:${mime};base64,${bytes.toString('base64')}`
}
