import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, test } from 'vitest'
import { waitFor } from '@gouda/server/test/helpers.ts'
import type { TestService } from '@gouda/server/testkit'
import type { AgentEvent, QueuedPrompt } from '../src/contract/events.ts'
import { bootWithAgents, newSession, primaryWorktree, promptsReceived, prompt, transcript, waitForState } from './support.ts'

const running: TestService[] = []
afterEach(async () => {
  for (const svc of running.splice(0)) await svc.close()
})

async function boot() {
  const booted = await bootWithAgents()
  running.push(booted.svc)
  const session = await newSession(booted.svc, await primaryWorktree(booted.svc))
  return { ...booted, session }
}

/** A one-pixel PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

async function files(entries: Record<string, Buffer | string>) {
  const dir = await mkdtemp(join(tmpdir(), 'gouda-files-'))
  for (const [name, content] of Object.entries(entries)) await writeFile(join(dir, name), content)
  return (name: string) => join(dir, name)
}

/** Sends a prompt with files and waits for its turn to end, returning the transcript then. */
async function sendWith(svc: TestService, sessionId: string, body: unknown) {
  const before = (await transcript(svc, sessionId)).filter((e) => e.type === 'turn_completed').length
  const res = await svc.post(`/v1/sessions/${sessionId}/prompt`, body)
  if (res.status !== 202) return { res, events: await transcript(svc, sessionId) }
  const events = await waitFor(async () => {
    const all = await transcript(svc, sessionId)
    return all.filter((e) => e.type === 'turn_completed').length > before && all
  })
  return { res, events }
}

const userMessage = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: 'user_message' }> => e.type === 'user_message').at(-1)!

test('an image on disk goes to Claude as an image, and the prompt in the transcript shows it', async () => {
  const { svc, agentState, session } = await boot()
  const at = await files({ 'shot.png': PNG })
  const { res, events } = await sendWith(svc, session.id, { text: 'echo look', files: [{ path: at('shot.png') }] })
  expect(res.status).toBe(202)
  expect(promptsReceived(agentState).at(-1)).toMatchObject({ text: 'echo look', blocks: [{ type: 'image', mimeType: 'image/png', bytes: PNG.length }] })
  const shown = userMessage(events)
  expect(shown).toMatchObject({ text: 'echo look', files: [{ name: 'shot.png', mimeType: 'image/png', size: PNG.length, path: at('shot.png'), image: { id: expect.any(String), mimeType: 'image/png' } }] })
  const served = await fetch(`${svc.url}/v1/agents/images/${shown.files![0]!.image!.id}`, { headers: { authorization: `Bearer ${svc.token}` } })
  expect(Buffer.from(await served.arrayBuffer())).toEqual(PNG)
})

test('any other file on disk, an image too big to send as one, or a folder, goes as a link Claude reads itself', async () => {
  const { svc, agentState, session } = await boot()
  const at = await files({ 'notes for claude.md': '# Plan', 'huge.png': Buffer.alloc(6 * 1024 * 1024) })
  const folder = at('')
  const { events } = await sendWith(svc, session.id, { text: 'echo read it', files: [{ path: at('notes for claude.md') }, { path: at('huge.png') }, { path: folder }] })
  const link = (path: string) => ({ type: 'resource_link', uri: pathToFileURL(path).href, name: path.split('/').filter(Boolean).at(-1) })
  expect(promptsReceived(agentState).at(-1)!.blocks).toEqual([link(at('notes for claude.md')), link(at('huge.png')), link(folder)])
  expect(userMessage(events).files).toEqual([
    { name: 'notes for claude.md', size: 6, path: at('notes for claude.md') },
    { name: 'huge.png', size: 6 * 1024 * 1024, path: at('huge.png') },
    { name: link(folder).name, path: folder.replace(/\/$/, ''), folder: true },
  ])
})

test('a pasted image goes as an image, and pasted text goes along with the prompt', async () => {
  const { svc, agentState, session } = await boot()
  const { events } = await sendWith(svc, session.id, {
    text: 'echo pasted',
    files: [
      { name: 'Pasted image.png', mimeType: 'image/png', data: PNG.toString('base64') },
      { name: 'snippet.txt', mimeType: 'text/plain', data: Buffer.from('const a = 1').toString('base64') },
    ],
  })
  expect(promptsReceived(agentState).at(-1)!.blocks).toEqual([
    { type: 'image', mimeType: 'image/png', bytes: PNG.length },
    { type: 'resource', uri: 'attachment:snippet.txt', text: 'const a = 1' },
  ])
  expect(userMessage(events).files!.map((f) => f.name)).toEqual(['Pasted image.png', 'snippet.txt'])
})

test('files alone make a prompt', async () => {
  const { svc, agentState, session } = await boot()
  const at = await files({ 'shot.png': PNG })
  const { res } = await sendWith(svc, session.id, { text: '', files: [{ path: at('shot.png') }] })
  expect(res.status).toBe(202)
  expect(promptsReceived(agentState).at(-1)).toMatchObject({ text: '', blocks: [{ type: 'image' }] })
})

test('files that can’t be sent are refused before Claude sees the prompt, saying why', async () => {
  const { svc, agentState, session } = await boot()
  const at = await files({ 'shot.png': PNG })
  const refused = async (body: unknown) => (await svc.post(`/v1/sessions/${session.id}/prompt`, body)).body.message as string
  expect(await refused({ text: 'x', files: [{ path: at('gone.png') }] })).toMatch(/gone\.png/)
  expect(await refused({ text: 'x', files: [{ path: 'relative/shot.png' }] })).toMatch(/shot\.png/)
  expect(await refused({ text: 'x', files: [{ name: 'huge.png', mimeType: 'image/png', data: Buffer.alloc(6 * 1024 * 1024).toString('base64') }] })).toMatch(/huge\.png.*5 MB/)
  expect(await refused({ text: 'x', files: [{ name: 'report.pdf', mimeType: 'application/pdf', data: 'JVBERi0=' }] })).toMatch(/report\.pdf/)
  expect(await refused({ text: 'x', files: Array.from({ length: 11 }, () => ({ path: at('shot.png') })) })).toMatch(/10 files/)
  expect(promptsReceived(agentState)).toEqual([])
})

test('a prompt queued while Claude works keeps its files, and sends them when its turn comes', async () => {
  const { svc, agentState, session } = await boot()
  const at = await files({ 'shot.png': PNG })
  await prompt(svc, session.id, 'permission')
  await waitForState(svc, session.id, 'needs_input')
  const queued = await svc.post(`/v1/sessions/${session.id}/prompt`, { text: 'echo later', files: [{ path: at('shot.png') }] })
  expect(queued.body).toEqual({ queued: true })
  const [entry] = (await svc.get(`/v1/sessions/${session.id}/queue`)).body as QueuedPrompt[]
  expect(entry).toMatchObject({ text: 'echo later', files: [{ name: 'shot.png', image: { mimeType: 'image/png' } }] })
  expect(JSON.stringify(entry)).not.toContain(PNG.toString('base64'))

  const request = (await transcript(svc, session.id)).find((e): e is Extract<AgentEvent, { type: 'request' }> => e.type === 'request')!
  await svc.post(`/v1/sessions/${session.id}/requests/${request.requestId}`, { optionId: 'allow' })
  await waitFor(async () => promptsReceived(agentState).some((p) => p.text === 'echo later'))
  expect(promptsReceived(agentState).find((p) => p.text === 'echo later')!.blocks).toEqual([{ type: 'image', mimeType: 'image/png', bytes: PNG.length }])
})
