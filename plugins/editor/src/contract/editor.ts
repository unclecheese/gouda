/** Paths on the wire are relative to the worktree root, `''` being the root itself, except `local-file`'s. */
export type EditorEntry = { name: string; dir: boolean }

/** A directory's children, folders first, without `.git` or `node_modules`. */
export type EditorListing = { entries: EditorEntry[] }

/** Every file git tracks, plus untracked files it doesn't ignore, in git's order. */
export type EditorFiles = { files: string[] }

export type EditorFile = { text: string }

/** The most `GET …/editor/local-file` reads: 1 MiB. */
export const MAX_LOCAL_FILE_BYTES = 1024 * 1024

/**
 * A text file or an image read read-only by absolute path, which may be anywhere on disk. `path` is as asked, with
 * `~/` expanded; `realPath` follows symlinks. `inWorktree` is the project worktree whose folder holds
 * the real path, and `relativePath` is where in it.
 */
export type LocalFile = {
  path: string
  realPath: string
  text: string
  size: number
  mtime: number
  inWorktree: string | null
  relativePath?: string
  /** The type of an image, which has no text: its bytes come from `GET …/editor/local-image`. */
  image?: string
}

/** The body of `PUT …/editor/file`. */
export type EditorWrite = { path: string; content: string }

/** What `POST …/editor/file` and `POST …/editor/folder` make. */
export type EditorEntryKind = 'file' | 'folder'

/** The body of `POST …/editor/file` and `POST …/editor/folder`, which make what's missing on the way to `path`. */
export type EditorCreate = { path: string }

/** Where the new file or folder is. */
export type EditorCreated = { path: string }

/** The body of `POST …/editor/rename`, which renames `path` to `name` in the same folder. A symlink is renamed itself. Answers with an `EditorCreated`. */
export type EditorRename = { path: string; name: string }

/** `revision` is the sha256 of the text as written. */
export type EditorSaved = { revision: string }

/**
 * Error codes the routes answer with:
 * - `path_outside` (403): the path leaves the worktree, by traversal or a symlink, or is a dangling symlink on write.
 * - `not_found` (404)
 * - `worktree_missing` (404): the worktree's folder isn't on disk.
 * - `unsupported_text` (422): invalid UTF-8 or NUL bytes.
 * - `unsupported_image` (422): `image` was asked for a file that isn't a previewable raster image.
 * - `image_too_large` (422): the image is over 32 MiB.
 * - `invalid_path` (400): `local-file` was given a relative path.
 * - `not_a_file` (422): `local-file` was given a folder, device or socket.
 * - `file_too_large` (422): `local-file` was given a file over `MAX_LOCAL_FILE_BYTES`.
 * - `unreadable` (403): `local-file` isn't allowed to read the file.
 * - `sensitive_path` (403): the file is in a credential location, such as `~/.ssh` or Gouda's data folder, or is a `.env` or private-key file outside the project's worktrees. `read`, `image`, `line-markers` and `working-line` refuse the credential locations too, for when home itself is a project.
 * - `exists` (409): something is already where a new or renamed file or folder, or a folder on the way to it, would go.
 * - `invalid_name` (400): a name in the path is empty, `.` or `..`, or holds a NUL, or a rename's new name holds a slash.
 * - `protected_path` (403): the path is the worktree itself, or is at or inside a `.git`.
 * - `worktree_unavailable` (409): the worktree is archived or still being created, so its files can't change.
 * - `trash_failed` (500): `DELETE …/editor/entry?path=`, which moves a file, folder or symlink itself to the Trash, couldn't, so it's still there.
 */
export type EditorErrorCode =
  | 'path_outside'
  | 'not_found'
  | 'worktree_missing'
  | 'unsupported_text'
  | 'unsupported_image'
  | 'image_too_large'
  | 'invalid_path'
  | 'not_a_file'
  | 'file_too_large'
  | 'unreadable'
  | 'sensitive_path'
  | 'exists'
  | 'invalid_name'
  | 'protected_path'
  | 'worktree_unavailable'
  | 'trash_failed'
