import type { IconName } from '@gouda/ui/kit.tsx'
import type { LinearStateType } from '../contract.ts'

const STATE_ICONS: Record<LinearStateType, IconName> = {
  triage: 'circle-help',
  backlog: 'circle-dashed',
  unstarted: 'circle',
  started: 'circle-dot',
  completed: 'circle-check',
  canceled: 'circle-x',
  duplicate: 'circle-x',
}

export const stateIcon = (type: string): IconName => STATE_ICONS[type as LinearStateType] ?? 'circle'
