/** A Claude subscription usage window, as last reported during a turn. */
export type PlanLimit = {
  /** Claude's name for the window: five_hour, seven_day, seven_day_opus, … */
  window: string
  status: 'allowed' | 'allowed_warning' | 'rejected'
  /** Percent of the window used, when Claude says. */
  utilization: number | null
  resetsAt: number | null
  at: number
}
