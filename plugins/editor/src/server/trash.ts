import { existsSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { exec, type ExecOptions, type ExecResult } from '@gouda/server/exec.ts'

/** Moves the file, folder or symlink at an absolute path to the Trash, rejecting with why it couldn't. */
export type Trash = (path: string) => Promise<void>

type Run = (file: string, args: string[], options: ExecOptions & { raw?: false }) => Promise<ExecResult>

const TRASH_COMMAND = '/usr/bin/trash'
const FINDER_DELETE = ['on run argv', 'tell application "Finder" to delete (POSIX file (item 1 of argv))', 'end run']

/** The useful part of a failure: Cocoa's own description of the error when it gives one. */
const reasonOf = (stderr: string) => (/Code=-?\d+ "([^"]+)"/.exec(stderr)?.[1] ?? stderr.trim().split('\n')[0]) || 'The Trash refused it.'

/**
 * The macOS Trash, so Finder can put the item back. macOS 15 and later have `trash`; older ones ask
 * Finder, which may follow a symlink to what it points at, so a symlink is refused there. Either way
 * a failure rejects, and nothing is ever deleted outright.
 */
export const macTrash = (run: Run = exec, hasTrashCommand = () => existsSync(TRASH_COMMAND)): Trash => async (path) => {
  const options = { cwd: dirname(path), timeoutMs: 30_000 }
  let result
  if (hasTrashCommand()) {
    result = await run(TRASH_COMMAND, ['-s', path], options)
  } else {
    if ((await lstat(path)).isSymbolicLink()) throw new Error("This macOS reaches the Trash through Finder, which may follow a symlink to its target, so Gouda won't send one. Delete it in a terminal instead.")
    result = await run('osascript', [...FINDER_DELETE.flatMap((line) => ['-e', line]), path], options)
  }
  if (result.timedOut) throw new Error('The Trash took too long to answer.')
  if (result.code !== 0) throw new Error(reasonOf(result.stderr))
}

const darwinTrash = macTrash()

export const systemTrash: Trash = async (path) => {
  if (process.platform !== 'darwin') throw new Error('Gouda can only move files to the macOS Trash.')
  await darwinTrash(path)
}
