import { isActive, type DockerContainerSummary } from '../contract.ts'
import type { DockerApi } from './api.ts'

const SHOWN = 5

export type ArchiveConcern = { message: string; details: string[]; more: number; action: { label: string; checked: boolean } }

/** What Docker has to say before a worktree is archived: its running containers, and an offer to stop them. */
export async function dockerArchiveConcern(api: Pick<DockerApi, 'get'>, worktreeId: string): Promise<ArchiveConcern | null> {
  const linked = await api.get<DockerContainerSummary[]>(`/v1/worktrees/${worktreeId}/containers`).catch(() => [])
  const running = linked.filter(isActive)
  if (!running.length) return null
  return {
    message: `${running.length} running container${running.length === 1 ? ' is' : 's are'} associated with this worktree`,
    details: running.slice(0, SHOWN).map((c) => c.name),
    more: Math.max(0, running.length - SHOWN),
    action: { label: 'Also stop its containers', checked: true },
  }
}
