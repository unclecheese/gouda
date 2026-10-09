import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { exec } from '@gouda/server/exec.ts'

/** Moves the file, folder or symlink at an absolute path to the Trash, rejecting with why it couldn't. */
export type Trash = (path: string) => Promise<void>

const TRASH_COMMAND = '/usr/bin/trash'
const FINDER_DELETE = ['on run argv', 'tell application "Finder" to delete (POSIX file (item 1 of argv))', 'end run']

/** The useful part of a failure: Cocoa's own description of the error when it gives one. */
const reasonOf = (stderr: string) => (/Code=-?\d+ "([^"]+)"/.exec(stderr)?.[1] ?? stderr.trim().split('\n')[0]) || 'The Trash refused it.'

/**
 * The macOS Trash, so Finder can put the item back. macOS 15 and later have `trash`; older ones ask
 * Finder. Either way a failure rejects, and nothing is ever deleted outright.
 */
export const systemTrash: Trash = async (path) => {
  if (process.platform !== 'darwin') throw new Error('Gouda can only move files to the macOS Trash.')
  const result = existsSync(TRASH_COMMAND)
    ? await exec(TRASH_COMMAND, ['-s', path], { cwd: dirname(path), timeoutMs: 30_000 })
    : await exec('osascript', [...FINDER_DELETE.flatMap((line) => ['-e', line]), path], { cwd: dirname(path), timeoutMs: 30_000 })
  if (result.timedOut) throw new Error('The Trash took too long to answer.')
  if (result.code !== 0) throw new Error(reasonOf(result.stderr))
}
