import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import type { JSX } from 'solid-js'
import { expect } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { EditorListing } from '@gouda/plugin-editor/contract/editor.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { App } from '../src/App.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

export const E = '/v1/worktrees/w1/editor'
export const list = (path: string) => `${E}/list?path=${encodeURIComponent(path)}`
export const read = (path: string) => `${E}/read?path=${encodeURIComponent(path)}`
/** A folder's entries; `[name, true]` is a folder. */
export const listing = (...entries: Array<[string, boolean?]>): EditorListing => ({ entries: entries.map(([name, dir]) => ({ name, dir: dir ?? false })) })

export const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, baseRemote: 'origin', defaultBranch: 'main', postCreateCommand: null, testPatterns: null, order: 0, createdAt: 0,
}
export const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'checkout', branch: 'checkout', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

/**
 * The shell on one project with one worktree, `w1`. With `app`, the whole App mounts, shortcuts
 * included; `inside` renders within the app's provider, e.g. to grab its state.
 */
export function mountShell(routes: Record<string, unknown> = {}, options: { app?: boolean; inside?: () => JSX.Element } = {}) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [],
    '/v1/worktrees/w1/notes': [], '/v1/worktrees/w1/context': { sections: [], block: '' },
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      {options.app ? <App /> : <AppProvider api={fake.api}>{options.inside?.()}<Shell /></AppProvider>}
    </StaticServiceProvider>
  ))
  return fake
}

export async function openTool(title: string) {
  await waitFor(() => expect(screen.getByTitle(title).hasAttribute('disabled')).toBe(false))
  fireEvent.click(screen.getByTitle(title))
}

/** Mounts the shell and opens the Editor from the tools rail. */
export async function mountEditor(routes: Record<string, unknown>) {
  const fake = mountShell(routes)
  await openTool('Editor')
  return fake
}

export const tree = () => within(screen.getByRole('region', { name: 'Files' }))
export const row = (name: string) => tree().getByRole('treeitem', { name })
export const shown = (path: string) => waitFor(() => expect(screen.getByRole('textbox', { name: `Contents of ${path}` })).toBeTruthy())

/** Clicks `path`'s row in the tree, its folders already open, and waits for the file to show. */
export async function openFile(path: string) {
  fireEvent.click(await waitFor(() => row(path.split('/').pop()!)))
  await shown(path)
}

export const writes = (calls: Array<{ method: string; path: string; body?: unknown }>) => calls.filter((c) => c.method === 'PUT')
