import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { Worktree } from '@gouda/protocol/domain.ts'
import { WorkflowSources } from '../src/server/sources.ts'
import { flow } from './support.ts'

const disk = vi.hoisted(() => ({ full: false }))

// A full disk: a temp file gets half its text, then the write fails.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  const writeFileSync: typeof fs.writeFileSync = (path, data, options) => {
    if (!disk.full || !String(path).endsWith('.tmp')) return fs.writeFileSync(path, data, options)
    fs.writeFileSync(path, String(data).slice(0, 4))
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
  }
  return { ...fs, default: { ...fs, writeFileSync }, writeFileSync }
})

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'gouda-source-writes-'))
  const home = join(root, 'home')
  const worktree = { id: 'w', path: join(root, 'checkout') } as Worktree
  const repo = join(worktree.path, '.gouda', 'workflows')
  mkdirSync(repo, { recursive: true })
  writeFileSync(join(repo, 'review.toml'), flow('Review', '[[steps]]\nid = "read"\n'))
  return { sources: new WorkflowSources(home, { policies: new Set() }), worktree, repo, user: join(home, '.gouda', 'workflows') }
}

test('a write that fails leaves neither its temp file nor a partial file behind, duplicate included', () => {
  const { sources, worktree, repo, user } = setup()
  disk.full = true
  try {
    expect(() => sources.duplicate(worktree, { layer: 'repo', file: 'review' })).toThrow('ENOSPC')
    expect(() => sources.create(worktree, 'repo', 'Triage')).toThrow('ENOSPC')
  } finally {
    disk.full = false
  }

  expect(readdirSync(user)).toEqual([])
  expect(readdirSync(repo)).toEqual(['review.toml'])
})
