import type { Tone } from '@gouda/ui/kit.tsx'
import { isActive, type DockerContainerSummary } from '../contract.ts'

const UNITS: Record<string, string> = { second: 's', minute: 'm', hour: 'h', day: 'd', week: 'w', month: 'mo', year: 'y' }

/** Docker's status sentence cut to fit a row: "Up 6 hours (healthy)" reads "Up 6h", "Exited (0) 3 days ago" reads "Exited 3d ago". */
export function shortStatus(status: string): string {
  return status
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/Less than a second/i, '<1s')
    .replace(/About an? (second|minute|hour|day|week|month|year)/i, (_, unit: string) => `1${UNITS[unit.toLowerCase()]}`)
    .replace(/(\d+) (second|minute|hour|day|week|month|year)s?\b/gi, (_, n: string, unit: string) => `${n}${UNITS[unit.toLowerCase()]}`)
    .replace(/\s+/g, ' ')
    .trim()
}

export const containerTone = (state: string): Tone =>
  state === 'running' ? 'ok'
  : state === 'paused' || state === 'restarting' ? 'warn'
  : state === 'exited' || state === 'dead' ? 'danger'
  : 'muted'

export type Group = { project: string | null; containers: DockerContainerSummary[]; running: number }

export const groupLabel = (g: Group): string => g.project ?? g.containers[0]?.name ?? ''

/** Compose projects as groups, loose containers as groups of one; groups with anything active come first. */
export function groupContainers(list: DockerContainerSummary[]): Group[] {
  const byProject = new Map<string, DockerContainerSummary[]>()
  const groups: Group[] = []
  for (const c of list) {
    if (c.composeProject) byProject.set(c.composeProject, [...(byProject.get(c.composeProject) ?? []), c])
    else groups.push({ project: null, containers: [c], running: isActive(c) ? 1 : 0 })
  }
  for (const [project, cs] of byProject) {
    cs.sort((a, b) => (a.composeService ?? a.name).localeCompare(b.composeService ?? b.name))
    groups.push({ project, containers: cs, running: cs.filter(isActive).length })
  }
  return groups.sort((a, b) => Number(b.running > 0) - Number(a.running > 0) || groupLabel(a).localeCompare(groupLabel(b)))
}

export function filterContainers(list: DockerContainerSummary[], query: string): DockerContainerSummary[] {
  const q = query.trim().toLowerCase()
  if (!q) return list
  return list.filter((c) => c.name.toLowerCase().includes(q) || c.image.toLowerCase().includes(q) || (c.composeProject ?? '').toLowerCase().includes(q))
}
