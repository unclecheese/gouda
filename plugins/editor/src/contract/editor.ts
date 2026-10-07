/** Every path on the wire is relative to the worktree root; `''` is the root itself. */
export type EditorEntry = { name: string; dir: boolean }

/** A directory's children, folders first, without `.git` or `node_modules`. */
export type EditorListing = { entries: EditorEntry[] }

/** Every file git tracks, plus untracked files it doesn't ignore, in git's order. */
export type EditorFiles = { files: string[] }

export type EditorFile = { text: string }

/** The body of `PUT …/editor/file`. */
export type EditorWrite = { path: string; content: string }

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
 */
export type EditorErrorCode = 'path_outside' | 'not_found' | 'worktree_missing' | 'unsupported_text' | 'unsupported_image' | 'image_too_large'
