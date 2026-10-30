import { afterEach, expect, test } from 'vitest'
import { bootService, type TestService } from './testkit.ts'

let svc: TestService
afterEach(async () => svc?.close())

test('settings start empty and can be patched', async () => {
  svc = await bootService()
  expect((await svc.get('/v1/settings')).body).toEqual({ claudePath: null, createWorktreeCommand: null, removeWorktreeCommand: null, sweepMergedWorktrees: null, needsInputSound: null, dockerConfirmDestructive: null, dockerShowStopped: null, keepAwake: null, browserPath: null, claudePermissionMode: null, notifyNeedsInput: null, notifyFinished: null, notifyError: null, dockBadge: null, globalContext: null })
  const res = await svc.patch('/v1/settings', { claudePath: '/opt/claude', createWorktreeCommand: '  wt add {branch} ' })
  expect(res.body).toMatchObject({ claudePath: '/opt/claude', createWorktreeCommand: 'wt add {branch}', removeWorktreeCommand: null })
})

test('the needs-input chime can be switched off, and only takes a boolean', async () => {
  svc = await bootService()
  expect((await svc.patch('/v1/settings', { needsInputSound: false })).body.needsInputSound).toBe(false)
  expect((await svc.patch('/v1/settings', { needsInputSound: 'off' })).status).toBe(400)
  expect((await svc.patch('/v1/settings', { needsInputSound: null })).body.needsInputSound).toBeNull()
})

test('the Docker switches take booleans and persist', async () => {
  svc = await bootService()
  expect((await svc.patch('/v1/settings', { dockerConfirmDestructive: false, dockerShowStopped: false })).body).toMatchObject({ dockerConfirmDestructive: false, dockerShowStopped: false })
  expect((await svc.patch('/v1/settings', { dockerShowStopped: 'no' })).status).toBe(400)
})

test('blank values clear a setting', async () => {
  svc = await bootService()
  await svc.patch('/v1/settings', { claudePath: '/opt/claude' })
  expect((await svc.patch('/v1/settings', { claudePath: '  ' })).body.claudePath).toBeNull()
})

test('settings survive a restart', async () => {
  svc = await bootService()
  const dataDir = svc.dataDir
  await svc.patch('/v1/settings', { removeWorktreeCommand: 'wt rm {branch}' })
  await svc.service.close()
  const again = await bootService({ dataDir })
  try {
    expect((await again.get('/v1/settings')).body.removeWorktreeCommand).toBe('wt rm {branch}')
  } finally {
    await again.close()
  }
})

test('unknown keys are rejected', async () => {
  svc = await bootService()
  expect((await svc.patch('/v1/settings', { nope: 1 })).status).toBe(400)
})
