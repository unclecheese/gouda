import { createResource, type Accessor } from 'solid-js'
import type { EditorFiles } from '@gouda/plugin-editor/contract/editor.ts'
import type { App } from './app.tsx'

const NONE: ReadonlySet<string> = new Set()

/**
 * A worktree's files, relative to its folder, as Go to file lists them. They're read again whenever
 * its git status changes, so a file Claude has just created counts. None while unknown.
 */
export function createWorktreeFiles(app: App, worktreeId: () => string | undefined): Accessor<ReadonlySet<string>> {
  const [files] = createResource(
    () => {
      const id = worktreeId()
      return id ? { id, status: app.data.git[id] } : null
    },
    ({ id }) => app.api.get<EditorFiles>(`/v1/worktrees/${id}/editor/files`).then((found) => new Set(found.files), () => NONE),
  )
  return () => files.latest ?? NONE
}
