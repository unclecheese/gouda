import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { EditorListing } from '@gouda/plugin-editor/contract/editor.ts'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError } from '../src/api/client.ts'
import { StaticServiceProvider } from '../src/api/service.tsx'
import { AppProvider } from '../src/state/app.tsx'
import { Shell } from '../src/shell/Shell.tsx'
import { fakeApi } from './fake-api.ts'
import './memory-storage.ts'

// jsdom has no object URLs, so each blob gets a numbered stand-in and revocations are recorded.
const urls = vi.hoisted(() => ({ made: [] as Blob[], revoked: [] as string[] }))

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  urls.made = []
  urls.revoked = []
  Object.assign(URL, {
    createObjectURL: (blob: Blob) => `blob:image-${urls.made.push(blob)}`,
    revokeObjectURL: (url: string) => void urls.revoked.push(url),
  })
})
afterEach(cleanup)

const E = '/v1/worktrees/w1/editor'
const list = (path: string) => `${E}/list?path=${encodeURIComponent(path)}`
const read = (path: string) => `${E}/read?path=${encodeURIComponent(path)}`
const image = (path: string) => `${E}/image?path=${encodeURIComponent(path)}`
const listing = (...names: string[]): EditorListing => ({ entries: names.map((name) => ({ name, dir: false })) })
const png = (byte: number) => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, byte])], { type: 'image/png' })

const project: Project = {
  id: 'p1', name: 'Alpha', slug: 'alpha', repoPath: '/code/alpha', colour: '#ff9357', label: null, iconPath: null, iconBackground: false, githubRepo: null, defaultBranch: 'main', postCreateCommand: null, order: 0, createdAt: 0,
}
const worktree: Worktree = {
  id: 'w1', projectId: 'p1', name: 'checkout', branch: 'checkout', path: '/code/alpha', isPrimary: true, archivedAt: null, prNumber: null, provisioning: null, order: 0, createdAt: 0,
}

const files = {
  [list('')]: listing('README.md', 'icon.svg', 'logo.png'),
  [read('README.md')]: { text: '# Alpha\n' },
  [read('icon.svg')]: { text: '<svg/>\n' },
  [image('logo.png')]: png(1),
}

async function mountEditor(routes: Record<string, unknown> = files) {
  const fake = fakeApi({
    '/v1/projects': [project], '/v1/worktrees': [worktree], '/v1/git/status': {}, '/v1/github/prs': {},
    '/v1/sessions': [], '/v1/sessions/running': { count: 0 },
    ...routes,
  })
  render(() => (
    <StaticServiceProvider client={fake.api}>
      <AppProvider api={fake.api}><Shell /></AppProvider>
    </StaticServiceProvider>
  ))
  await waitFor(() => expect(screen.getByTitle('Editor').hasAttribute('disabled')).toBe(false))
  fireEvent.click(screen.getByTitle('Editor'))
  return fake
}

const row = (name: string) => within(screen.getByRole('region', { name: 'Files' })).getByRole('button', { name })
const open = async (name: string) => fireEvent.click(await waitFor(() => row(name)))
const shown = () => screen.queryByRole('img', { name: 'logo.png' })?.getAttribute('src')
const calls = (fake: ReturnType<typeof fakeApi>, path: string) => fake.calls.filter((c) => c.path === path)

test('an image opens fitted in its own tab, from its bytes, without a text read or a code editor', async () => {
  const fake = await mountEditor()
  await open('logo.png')
  await waitFor(() => expect(shown()).toBe('blob:image-1'))
  expect(urls.made).toEqual([files[image('logo.png')]])
  expect(screen.getByRole('tab', { name: 'logo.png' })).toBeTruthy()
  expect(screen.getByText('logo.png', { selector: '.editor-path' })).toBeTruthy()
  expect(calls(fake, read('logo.png'))).toEqual([])
  expect(document.querySelector('.cm-editor')).toBeNull()
})

test('the image says it is loading until its bytes arrive', async () => {
  let arrive!: (blob: Blob) => void
  await mountEditor({ ...files, [image('logo.png')]: new Promise<Blob>((resolve) => (arrive = resolve)) })
  await open('logo.png')
  expect(await screen.findByText('Loading image…')).toBeTruthy()
  arrive(png(1))
  await waitFor(() => expect(shown()).toBe('blob:image-1'))
  expect(screen.queryByText('Loading image…')).toBeNull()
})

test('an image reloads when the window regains focus, letting go of the old bytes', async () => {
  const fake = await mountEditor()
  await open('logo.png')
  await waitFor(() => expect(shown()).toBe('blob:image-1'))
  fake.routes[image('logo.png')] = png(2)
  fireEvent.focus(window)
  await waitFor(() => expect(shown()).toBe('blob:image-2'))
  expect(urls.made[1]).toBe(fake.routes[image('logo.png')])
  expect(urls.revoked).toEqual(['blob:image-1'])
})

test('an image that fails to load, or to decode, says it cannot be previewed', async () => {
  const fake = await mountEditor({ ...files, [image('logo.png')]: new ApiError(422, 'image_too_large', 'This image is too large to preview.') })
  await open('logo.png')
  expect(await screen.findByText('Unable to preview this image.')).toBeTruthy()

  fake.routes[image('logo.png')] = png(1)
  fireEvent.focus(window)
  await waitFor(() => expect(shown()).toBe('blob:image-1'))
  fireEvent.error(screen.getByRole('img', { name: 'logo.png' }))
  expect(await screen.findByText('Unable to preview this image.')).toBeTruthy()
  expect(urls.revoked).toEqual(['blob:image-1'])
})

test('closing an image tab lets go of its bytes and stops reloading it', async () => {
  const fake = await mountEditor()
  await open('logo.png')
  await waitFor(() => expect(shown()).toBe('blob:image-1'))
  fireEvent.click(screen.getByRole('button', { name: 'Close logo.png' }))
  await waitFor(() => expect(screen.getByText('No file open')).toBeTruthy())
  expect(urls.revoked).toEqual(['blob:image-1'])
  fireEvent.focus(window)
  expect(calls(fake, image('logo.png'))).toHaveLength(1)
})

test('switching between an image and a text file shows each in turn', async () => {
  await mountEditor()
  await open('logo.png')
  await waitFor(() => expect(shown()).toBe('blob:image-1'))
  await open('README.md')
  await waitFor(() => expect(codeEditor().text()).toBe('# Alpha\n'))
  expect(shown()).toBeUndefined()
  fireEvent.dblClick(screen.getByRole('tab', { name: 'README.md' }))
  await open('logo.png')
  await waitFor(() => expect(shown()).toBe('blob:image-2'))
  expect(document.querySelector('.cm-editor')).toBeNull()
})

test('an SVG opens as text', async () => {
  const fake = await mountEditor()
  await open('icon.svg')
  await waitFor(() => expect(codeEditor().text()).toBe('<svg/>\n'))
  expect(calls(fake, image('icon.svg'))).toEqual([])
})
