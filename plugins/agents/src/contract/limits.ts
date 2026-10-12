import type { PlanWindow } from '@gouda/protocol/domain.ts'

/** A Claude subscription usage window as last read from Claude or reported during a turn, with how near its limit it is. */
export type PlanLimit = PlanWindow & {
  status: 'allowed' | 'allowed_warning' | 'rejected'
  at: number
}

/** The plan limits the usage meter shows. Not available where plan limits don't apply: an API key, Bedrock or Vertex. */
export type PlanLimits = { available: boolean; limits: PlanLimit[] }
