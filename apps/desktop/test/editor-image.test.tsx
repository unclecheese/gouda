import { cleanup, fireEvent, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { codeEditor } from '@gouda/ui/code-editor/testing.ts'
import { ApiError } from '../src/api/client.ts'
import { E, list, listing, mountEditor, mountShell, read, row } from './editor-support.tsx'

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

const image = (path: string) => `${E}/image?path=${encodeURIComponent(path)}`
const png = (byte: number) => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, byte])], { type: 'image/png' })

const files = {
  [list('')]: listing(['README.md'], ['icon.svg'], ['logo.png']),
  [read('README.md')]: { text: '# Alpha\n' },
  [read('icon.svg')]: { text: '<svg/>\n' },
  [image('logo.png')]: png(1),
}

const open = async (name: string) => fireEvent.click(await waitFor(() => row(name)))
const shown = () => screen.queryByRole('img', { name: 'logo.png' })?.getAttribute('src')
const calls = (fake: ReturnType<typeof mountShell>, path: string) => fake.calls.filter((c) => c.path === path)

test('an image opens fitted in its own tab, from its bytes, without a text read or a code editor', async () => {
  const fake = await mountEditor(files)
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
  const fake = await mountEditor(files)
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
  const fake = await mountEditor(files)
  await open('logo.png')
  await waitFor(() => expect(shown()).toBe('blob:image-1'))
  fireEvent.click(screen.getByRole('button', { name: 'Close logo.png' }))
  await waitFor(() => expect(screen.getByText('No file open')).toBeTruthy())
  expect(urls.revoked).toEqual(['blob:image-1'])
  fireEvent.focus(window)
  expect(calls(fake, image('logo.png'))).toHaveLength(1)
})

test('switching between an image and a text file shows each in turn', async () => {
  await mountEditor(files)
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
  const fake = await mountEditor(files)
  await open('icon.svg')
  await waitFor(() => expect(codeEditor().text()).toBe('<svg/>\n'))
  expect(calls(fake, image('icon.svg'))).toEqual([])
})
