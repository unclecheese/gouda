import { cleanup, fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Session } from '@gouda/protocol/domain.ts'
import type { AgentEventRecord, AgentToolCall } from '@gouda/plugin-agents/contract/events.ts'
import type { EditorFiles } from '@gouda/plugin-editor/contract/editor.ts'
import { E, mountShell } from './editor-support.tsx'

// jsdom has no object URLs, so each blob gets a numbered stand-in and revocations are recorded.
const urls = vi.hoisted(() => ({ made: [] as Blob[], revoked: [] as string[] }))

beforeEach(() => {
  globalThis.localStorage?.clear?.()
  Element.prototype.scrollIntoView = vi.fn()
  urls.made = []
  urls.revoked = []
  Object.assign(URL, {
    createObjectURL: (blob: Blob) => `blob:image-${urls.made.push(blob)}`,
    revokeObjectURL: (url: string) => void urls.revoked.push(url),
  })
})
afterEach(cleanup)

const session: Session = {
  id: 's1', worktreeId: 'w1', title: 'Report', harness: 'claude', acpSessionId: null, state: 'idle', order: 0, createdAt: 0, closedAt: null,
}

const png = (byte: number) => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, byte])], { type: 'image/png' })
const image = (id: string) => `/v1/agents/images/${id}`

const snap: AgentToolCall = {
  id: 't1', title: 'Took a screenshot of /settings', status: 'completed', verb: 'took', subject: 'a screenshot of /settings', output: '{"width":2}',
  images: [{ id: 'a'.repeat(64), mimeType: 'image/png' }, { id: 'b'.repeat(64), mimeType: 'image/png' }],
}

function mount(tools: AgentToolCall[], routes: Record<string, unknown> = {}) {
  const records: AgentEventRecord[] = [
    { sessionId: 's1', seq: 1, at: 0, event: { type: 'user_message', text: 'check the page' } },
    ...tools.map((tool, i): AgentEventRecord => ({ sessionId: 's1', seq: 2 + i, at: 0, event: { type: 'tool', tool } })),
  ]
  return mountShell({
    '/v1/sessions': [session],
    '/v1/sessions/s1/events': records,
    '/v1/sessions/s1/commands': [],
    [`${E}/files`]: { files: [] } satisfies EditorFiles,
    [image('a'.repeat(64))]: png(1),
    [image('b'.repeat(64))]: png(2),
    ...routes,
  })
}

const thumbnails = () => [...document.querySelectorAll<HTMLImageElement>('.tool-images img')]

test('a tool row shows its images as thumbnails, from their bytes', async () => {
  const fake = mount([snap, { id: 't2', title: 'npm test', kind: 'execute', status: 'completed', path: 'npm test' }])
  await waitFor(() => expect(thumbnails().map((img) => img.getAttribute('src'))).toEqual(['blob:image-1', 'blob:image-2']))
  expect(document.querySelectorAll('.tool-images')).toHaveLength(1)
  expect(fake.calls.filter((c) => c.path.startsWith('/v1/agents/images/')).map((c) => c.path)).toEqual([image('a'.repeat(64)), image('b'.repeat(64))])
  expect(document.querySelector('.tool-detail')).toBeNull()
})

test('clicking a thumbnail opens it full size, and closing lets it go back to the strip', async () => {
  mount([snap])
  await waitFor(() => expect(thumbnails()).toHaveLength(2))
  fireEvent.click(screen.getByRole('button', { name: 'Open image 2 full size' }))

  const dialog = await screen.findByRole('dialog', { name: 'Took a screenshot of /settings' })
  expect(within(dialog).getByRole('img').getAttribute('src')).toBe('blob:image-2')
  expect(document.querySelector('.tool-detail')).toBeNull()

  fireEvent.click(within(dialog).getByTitle('Close'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(thumbnails()).toHaveLength(2)
  expect(urls.revoked).toEqual([])
})

test('an image that fails to load says so in its place', async () => {
  mount([snap], { [image('b'.repeat(64))]: new Error('gone') })
  await waitFor(() => expect(thumbnails()).toHaveLength(1))
  expect(screen.getByTitle('Unable to load this image.')).toBeTruthy()
})

test('leaving the session lets go of its images', async () => {
  mount([snap])
  await waitFor(() => expect(thumbnails()).toHaveLength(2))
  cleanup()
  expect(urls.revoked.sort()).toEqual(['blob:image-1', 'blob:image-2'])
})
