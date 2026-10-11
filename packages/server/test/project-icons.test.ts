import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { Project } from '@gouda/protocol/domain.ts'
import { addProject, waitFor } from './helpers.ts'
import { initRepo } from './repos.ts'
import { bootService, type TestService } from './testkit.ts'

const services: TestService[] = []
afterEach(async () => {
  for (const svc of services.splice(0)) await svc.close()
})

async function boot(dataDir?: string, env?: NodeJS.ProcessEnv) {
  const svc = await bootService({ dataDir, ...(env && { env }) })
  services.push(svc)
  return svc
}

function png(width: number, height = width): Buffer {
  const buf = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(buf)
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

function put(repo: string, path: string, content: Buffer | string) {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  writeFileSync(join(repo, path), content)
}

test('a project with an app icon uses it', async () => {
  const svc = await boot()
  const repo = await initRepo()
  put(repo, 'public/favicon.ico', '')
  put(repo, 'app/assets/images/favicon/apple-touch-icon.png', png(180))
  put(repo, 'app/assets/images/favicon/android-chrome-512x512.png', png(512))
  put(repo, 'node_modules/pkg/icon.png', png(1024))
  put(repo, '.claude/worktrees/x/icon.png', png(1024))
  const project = await addProject(svc, repo)
  expect(project).toMatchObject({ iconPath: 'app/assets/images/favicon/android-chrome-512x512.png', label: null })

  const icon = await svc.get(`/v1/projects/${project.id}/icon`)
  expect(icon.status).toBe(200)
  expect(icon.body.dataUrl).toBe(`data:image/png;base64,${png(512).toString('base64')}`)
})

test('a project without one gets an unused colour and no icon', async () => {
  const svc = await boot()
  const first = await addProject(svc, await initRepo())
  const second = await addProject(svc, await initRepo())
  expect(second.iconPath).toBeNull()
  expect(second.colour).not.toBe(first.colour)
  expect((await svc.get(`/v1/projects/${second.id}/icon`)).status).toBe(404)
  expect((await svc.get(`/v1/projects/${second.id}/icon-suggestion`)).body).toEqual({ path: null })
})

test('the icon, colour and label can be changed in settings', async () => {
  const svc = await boot()
  const repo = await initRepo()
  put(repo, 'brand/mark.png', png(256))
  const project = await addProject(svc, repo)
  expect(project.iconPath).toBe('brand/mark.png')

  const colour = await svc.patch(`/v1/projects/${project.id}`, { iconPath: null, colour: '#56d4c4', label: 'GD' })
  expect(colour.body).toMatchObject({ iconPath: null, colour: '#56d4c4', label: 'GD' })
  const icon = await svc.patch(`/v1/projects/${project.id}`, { iconPath: './brand/mark.png' })
  expect(icon.body.iconPath).toBe('brand/mark.png')
  expect((await svc.patch(`/v1/projects/${project.id}`, { label: '' })).body.label).toBeNull()
})

test('an icon can sit on the project colour', async () => {
  const svc = await boot()
  const repo = await initRepo()
  put(repo, 'icon.png', png(128))
  const project = await addProject(svc, repo)
  expect(project.iconBackground).toBe(false)
  const res = await svc.patch(`/v1/projects/${project.id}`, { iconBackground: true, colour: '#7ee787' })
  expect(res.body).toMatchObject({ iconPath: 'icon.png', iconBackground: true, colour: '#7ee787' })
  expect((await svc.patch(`/v1/projects/${project.id}`, { iconBackground: 'yes' })).status).toBe(400)
})

test('icon paths must be a readable image inside the repo', async () => {
  const svc = await boot()
  const repo = await initRepo()
  put(repo, 'notes.txt', 'hello')
  put(repo, 'icon.icns', 'x')
  const outside = await mkdtemp(join(tmpdir(), 'gouda-outside-'))
  writeFileSync(join(outside, 'icon.png'), png(64))
  const project = await addProject(svc, repo)
  for (const iconPath of ['missing.png', 'notes.txt', 'icon.icns', join(outside, 'icon.png'), `../${outside.split('/').pop()}/icon.png`, '']) {
    const res = await svc.patch(`/v1/projects/${project.id}`, { iconPath })
    expect(res.status, iconPath).toBe(400)
    expect(res.body.error).toBe('invalid_icon')
  }
})

test('an icon whose name starts with two dots is inside the repo', async () => {
  const svc = await boot()
  const repo = await initRepo()
  put(repo, '..icon.png', png(64))
  const project = await addProject(svc, repo)
  expect((await svc.patch(`/v1/projects/${project.id}`, { iconPath: '..icon.png' })).body.iconPath).toBe('..icon.png')
  expect((await svc.get(`/v1/projects/${project.id}/icon`)).status).toBe(200)
})

test('an icon swapped for a symlink out of the repo after it was set is not served', async () => {
  const svc = await boot()
  const repo = await initRepo()
  put(repo, 'icon.png', png(64))
  const project = await addProject(svc, repo)
  expect(project.iconPath).toBe('icon.png')
  const outside = await mkdtemp(join(tmpdir(), 'gouda-outside-'))
  writeFileSync(join(outside, 'logo.png'), png(64))
  rmSync(join(repo, 'icon.png'))
  symlinkSync(join(outside, 'logo.png'), join(repo, 'icon.png'))
  expect(await svc.get(`/v1/projects/${project.id}/icon`)).toMatchObject({ status: 404, body: { error: 'not_found' } })
})

test('an icon in a credential folder is not served when home is the project', async () => {
  const home = await initRepo()
  const svc = await boot(undefined, { ...process.env, HOME: home })
  const project = await addProject(svc, home)
  put(home, '.ssh/qr.png', png(64))
  put(home, 'logo.png', png(64))
  expect((await svc.patch(`/v1/projects/${project.id}`, { iconPath: '.ssh/qr.png' })).status).toBe(200)
  expect((await svc.get(`/v1/projects/${project.id}/icon`)).status).toBe(404)
  expect((await svc.patch(`/v1/projects/${project.id}`, { iconPath: 'logo.png' })).status).toBe(200)
  expect((await svc.get(`/v1/projects/${project.id}/icon`)).status).toBe(200)
})

test('colours must be hex and labels are short', async () => {
  const svc = await boot()
  const project = await addProject(svc, await initRepo())
  expect((await svc.patch(`/v1/projects/${project.id}`, { colour: 'red' })).status).toBe(400)
  expect((await svc.patch(`/v1/projects/${project.id}`, { label: 'TOOLONG' })).status).toBe(400)
})

test('existing projects are scanned for an icon once', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'gouda-icons-'))
  const first = await boot(dataDir)
  const repo = await initRepo()
  const project = await addProject(first, repo)
  expect(project.iconPath).toBeNull()
  put(repo, 'public/icon.png', png(192))
  first.service.db.run('UPDATE projects SET icon_scanned = 0')
  await first.close()
  services.splice(0)

  const second = await boot(dataDir)
  await waitFor(async () => ((await second.get('/v1/projects')).body as Project[])[0]!.iconPath === 'public/icon.png')

  second.service.db.run('UPDATE projects SET icon_path = NULL')
  await second.close()
  services.splice(0)
  const third = await boot(dataDir)
  expect(((await third.get('/v1/projects')).body as Project[])[0]!.iconPath).toBeNull()
})
