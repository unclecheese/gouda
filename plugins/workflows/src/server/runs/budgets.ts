import type { Usage } from '@gouda/protocol/domain.ts'
import { BUDGET_LIMITS, type BudgetLimit } from '../../budget.ts'
import type { TurnAdmission, WorkflowBudget } from '../../contract.ts'
import type { RunRecord } from '../store.ts'
import type { RunState } from './state.ts'

// Costs add up in floating point, so they compare to the millionth of a dollar.
const measured = (limit: BudgetLimit, usage: Usage): number =>
  limit.noun ? usage[limit.measure] : Math.round(usage[limit.measure] * 1e6) / 1e6

/** "$1.04 of $1.00", "2 of 2 turns", "12,400 of 10,000 input tokens". */
function reads(limit: BudgetLimit, spent: number, max: number): string {
  if (!limit.noun) return `$${spent.toFixed(2)} of $${max.toFixed(2)}`
  return `${spent.toLocaleString('en-US')} of ${max.toLocaleString('en-US')} ${limit.noun}${max === 1 ? '' : 's'}`
}

/** The first limit `spent` has reached, or with `past`, gone over, as the safety rail says it. */
export function budgetBreach(scope: string, budget: WorkflowBudget | undefined, spent: Usage, past: boolean): string | null {
  for (const limit of BUDGET_LIMITS) {
    const max = budget?.[limit.key]
    if (max == null) continue
    const used = measured(limit, spent)
    if (past ? used > max : used >= max) return `${scope} budget reached: ${reads(limit, used, max)}.`
  }
  return null
}

/**
 * The first limit the run's tree or the tree of a run above it has reached, or with `past`, gone over. Each
 * run's budget holds everything spent beneath it, so a child's own budget only tightens what's above.
 */
function treeBreach(state: RunState, run: RunRecord, past: boolean): string | null {
  for (let at: RunRecord | undefined = run; at; at = at.parentRunId ? state.run(at.parentRunId) : undefined) {
    const breach = budgetBreach(at === run ? 'Run' : `Run '${at.name}'`, at.def.budget, state.spent(at.id), past)
    if (breach) return breach
  }
  return null
}

/** The limit the run or a run above it has already reached, which no retry can get past. */
export const runBudgetReached = (state: RunState, run: RunRecord): string | null => treeBreach(state, run, false)

/**
 * Lets a step's Claude turn start only while neither its current attempt's budget nor the budget of its run
 * or any run above is reached, and reserves it so turns beside and below it count it. Settling records what
 * it spent and names the limit it took the step or a run over. A reservation counts a turn but none of its
 * spend, so turns that start side by side can each go over a cost or token limit by what one turn spends.
 */
export function admitTurn(state: RunState, run: RunRecord, stepId: string, budget: WorkflowBudget | undefined): TurnAdmission {
  const breach = (past: boolean) => treeBreach(state, run, past) ?? budgetBreach('Step', budget, state.spent(run.id, stepId), past)
  const refused = breach(false)
  if (refused) return { admitted: false, error: refused }
  const turnId = state.reserveTurn({ rootRunId: run.rootRunId, runId: run.id, stepId })
  return {
    admitted: true,
    settle: (usage) => {
      state.settleTurn(turnId, usage)
      return breach(true)
    },
    release: () => state.releaseTurn(turnId),
    amend: (usage) => state.amendTurn(turnId, usage),
  }
}
