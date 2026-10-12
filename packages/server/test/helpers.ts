import type { Project, Worktree } from '@gouda/protocol/domain.ts'
import type { KeepAwakeSpawn } from '../src/keep-awake.ts'
import type { TestService } from './testkit.ts'

export async function addProject(svc: TestService, path: string): Promise<Project> {
  const res = await svc.post('/v1/projects', { path })
  if (res.status !== 201) throw new Error(JSON.stringify(res.body))
  return res.body as Project
}

/** Whether anything is left in a process group. Signal 0 only checks; nothing is sent. */
export const groupAlive = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** Creates a worktree and waits for provisioning to finish (either way). */
export async function createWorktree(svc: TestService, project: Project, body: Record<string, unknown>): Promise<Worktree> {
  const res = await svc.post(`/v1/projects/${project.id}/worktrees`, body)
  if (res.status !== 201) throw new Error(JSON.stringify(res.body))
  const id = (res.body as Worktree).id
  return waitFor(async () => {
    const worktrees = (await svc.get(`/v1/worktrees?projectId=${project.id}`)).body as Worktree[]
    const worktree = worktrees.find((w) => w.id === id)
    return worktree && worktree.provisioning?.status !== 'running' ? worktree : null
  })
}

/** Waits for a worktree's record to follow a checkout onto `branch`, asking for its status to look sooner than the watcher would. */
export async function followed(svc: TestService, worktree: Worktree, branch: string): Promise<Worktree> {
  return waitFor(async () => {
    await svc.get(`/v1/worktrees/${worktree.id}/status`)
    const worktrees = (await svc.get(`/v1/worktrees?projectId=${worktree.projectId}`)).body as Worktree[]
    return worktrees.find((w) => w.id === worktree.id && w.branch === branch)
  })
}

/** Stands in for spawning `caffeinate`: records each spawn's argv and whether it has been killed. */
export function fakeKeepAwake() {
  const spawned: Array<{ argv: string[]; killed: boolean }> = []
  const spawn: KeepAwakeSpawn = (command, args) => {
    const held = { argv: [command, ...args], killed: false }
    spawned.push(held)
    return { kill: () => void (held.killed = true) }
  }
  return { spawn, spawned, holding: () => spawned.filter((s) => !s.killed).length }
}
