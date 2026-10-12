/** A Claude subscription usage window, as last read from Claude or reported during a turn. */
export type PlanLimit = {
  /** Claude's name for the window: five_hour, seven_day, seven_day_opus, … */
  window: string
  status: 'allowed' | 'allowed_warning' | 'rejected'
  /** Percent of the window used, when Claude says. */
  utilization: number | null
  resetsAt: number | null
  at: number
}

/** The plan limits the usage meter shows. Not available where plan limits don't apply: an API key, Bedrock or Vertex. */
export type PlanLimits = { available: boolean; limits: PlanLimit[] }
