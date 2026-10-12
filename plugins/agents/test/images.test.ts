import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { z } from 'zod'
import type { Project } from '@gouda/protocol/domain.ts'
import type { TestService } from '@gouda/server/testkit'
import { createWorktree } from '@gouda/server/test/helpers.ts'
import { agentTool, WithImages } from '../src/server/tools.ts'
import { bootWithAgents, callTool, newSession, primaryWorktree, transcript, turn } from './support.ts'

let svc: TestService | undefined
afterEach(async () => {
  await svc?.close()
  svc = undefined
})

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

/** A PNG made distinct by `n`. */
const png = (n: number) => Buffer.concat([PNG, Buffer.from([n])])

const snap = agentTool({
  name: 'snap',
  description: 'Takes a picture.',
  input: z.object({ svg: z.boolean().optional(), n: z.number().optional() }),
  risk: 'read',
  row: () => ({ verb: 'took', subject: 'a picture' }),
  handler: ({ svg, n }) => new WithImages({ width: 2, height: 1 }, [
    { mimeType: 'image/png', data: n == null ? PNG : png(n) },
    ...(svg ? [{ mimeType: 'image/svg+xml', data: SVG }] : []),
  ]),
})

async function boot(images?: { maxBytes?: number; maxWorktreeBytes?: number }) {
  const booted = await bootWithAgents({ tools: [snap], images })
  svc = booted.svc
  return { svc: booted.svc, worktree: await primaryWorktree(booted.svc) }
}

const image = (svc: TestService, id: string) => fetch(`${svc.url}/v1/agents/images/${id}`, { headers: { authorization: `Bearer ${svc.token}` } })

test('an image a tool returns reaches its transcript row, and the route serves its bytes', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)

  const call = await callTool(svc, session.id, 'snap')

  expect(call).toMatchObject({ status: 'completed', title: 'Took a picture', images: [{ id: sha(PNG), mimeType: 'image/png' }] })
  expect(JSON.parse(call.output!)).toEqual({ width: 2, height: 1 })
  const res = await image(svc, sha(PNG))
  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toBe('image/png')
  expect(Buffer.from(await res.arrayBuffer())).toEqual(PNG)
})

test('the transcript holds no image bytes', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)
  await callTool(svc, session.id, 'snap')

  const stored = JSON.stringify(await transcript(svc, session.id))
  expect(stored).not.toContain(PNG.toString('base64'))
  expect(stored).toContain(sha(PNG))
})

test('only raster images are kept', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)

  const call = await callTool(svc, session.id, 'snap', { svg: true })

  expect(call.images).toEqual([{ id: sha(PNG), mimeType: 'image/png' }])
  expect((await image(svc, sha(SVG))).status).toBe(404)
})

test('the route serves only images it holds, by their hash', async () => {
  const { svc } = await boot()
  expect((await image(svc, sha(PNG))).status).toBe(404)
  expect((await image(svc, '..%2Fagents.sqlite')).status).toBe(404)
  expect((await fetch(`${svc.url}/v1/agents/images/${sha(PNG)}`)).status).toBe(401)
})

test('an image is deleted with the last worktree that showed it', async () => {
  const { svc, worktree } = await boot()
  const project = { id: worktree.projectId } as Project
  const feature = await createWorktree(svc, project, { name: 'feature' })
  const other = await createWorktree(svc, project, { name: 'other' })
  await callTool(svc, (await newSession(svc, feature)).id, 'snap')
  await callTool(svc, (await newSession(svc, other)).id, 'snap')
  const file = join(svc.dataDir, 'agents', 'images', sha(PNG))
  expect(existsSync(file)).toBe(true)

  await svc.post(`/v1/worktrees/${feature.id}/archive`)
  expect((await svc.del(`/v1/worktrees/${feature.id}`)).status).toBe(204)
  expect((await image(svc, sha(PNG))).status).toBe(200)

  await svc.post(`/v1/worktrees/${other.id}/archive`)
  expect((await svc.del(`/v1/worktrees/${other.id}`)).status).toBe(204)
  expect((await image(svc, sha(PNG))).status).toBe(404)
  expect(existsSync(file)).toBe(false)
})

test('an image over the size cap isn’t kept', async () => {
  const { svc, worktree } = await boot({ maxBytes: PNG.length - 1 })
  const session = await newSession(svc, worktree)

  const call = await callTool(svc, session.id, 'snap')

  expect(call).toMatchObject({ status: 'completed' })
  expect(call.images).toBeUndefined()
  expect((await image(svc, sha(PNG))).status).toBe(404)
})

test('past a worktree’s total, its oldest images are dropped', async () => {
  const size = png(0).length
  const { svc, worktree } = await boot({ maxWorktreeBytes: size * 2 })
  const session = await newSession(svc, worktree)

  for (const n of [1, 2, 3]) await callTool(svc, session.id, 'snap', { n })

  expect((await image(svc, sha(png(1)))).status).toBe(404)
  expect(existsSync(join(svc.dataDir, 'agents', 'images', sha(png(1))))).toBe(false)
  expect((await image(svc, sha(png(2)))).status).toBe(200)
  expect((await image(svc, sha(png(3)))).status).toBe(200)
})

test('archiving a worktree deletes the images only it showed', async () => {
  const { svc, worktree } = await boot()
  const feature = await createWorktree(svc, { id: worktree.projectId } as Project, { name: 'feature' })
  await callTool(svc, (await newSession(svc, feature)).id, 'snap', { n: 1 })
  await callTool(svc, (await newSession(svc, feature)).id, 'snap')
  await callTool(svc, (await newSession(svc, worktree)).id, 'snap')

  expect((await svc.post(`/v1/worktrees/${feature.id}/archive`)).status).toBeLessThan(300)

  expect((await image(svc, sha(png(1)))).status).toBe(404)
  expect((await image(svc, sha(PNG))).status).toBe(200)
})

test('an image from another MCP server’s tool reaches its transcript row, and the route serves its bytes', async () => {
  const { svc, worktree } = await boot()
  const session = await newSession(svc, worktree)

  const events = await turn(svc, session.id, `screenshot ${PNG.toString('base64')}`)

  const call = events.flatMap((e) => (e.type === 'tool' ? [e.tool] : [])).at(-1)
  expect(call).toMatchObject({ status: 'completed', images: [{ id: sha(PNG), mimeType: 'image/png' }] })
  expect(Buffer.from(await (await image(svc, sha(PNG))).arrayBuffer())).toEqual(PNG)
})
