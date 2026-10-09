import { createContext, useContext } from 'solid-js'
import type { ProblemPlace, WorkflowDef, WorkflowProblem } from '../../contract.ts'

export type PlacedProblem = Required<WorkflowProblem>

type List = 'input' | 'output' | 'trigger'

const LISTS: Record<List, 'inputs' | 'outputs' | 'triggers'> = { input: 'inputs', output: 'outputs', trigger: 'triggers' }

/** Whether the definition has the place a problem points at, so it can show there. */
function present(def: WorkflowDef, at: ProblemPlace): boolean {
  if ('step' in at) return def.steps.some((step) => step.id === at.step)
  const list = (Object.keys(LISTS) as List[]).find((each) => each in at)!
  return (at as Record<List, number>)[list] < (def[LISTS[list]]?.length ?? 0)
}

/** The problems the editor shows on fields: those placed somewhere the definition has. */
export const shownOnFields = (def: WorkflowDef | null, placed: readonly PlacedProblem[]): PlacedProblem[] =>
  def ? placed.filter((problem) => present(def, problem.at)) : []

/** The problems left for the Problems fold: `problems`, less one of each shown on a field. */
export function unplaced(problems: readonly string[], onFields: readonly PlacedProblem[]): string[] {
  const left = onFields.map((problem) => problem.message)
  return problems.filter((problem) => {
    const at = left.indexOf(problem)
    if (at < 0) return true
    left.splice(at, 1)
    return false
  })
}

/** The problems shown on fields, for the Outline, Graph and inspectors to point out. */
export const PlacedProblems = createContext<() => readonly PlacedProblem[]>(() => [])

/** Problems at a place in the definition, as the inspectors and the Outline ask for them. */
export function useProblems() {
  const placed = useContext(PlacedProblems)
  const messages = (match: (at: ProblemPlace) => boolean) => placed().filter((problem) => match(problem.at)).map((problem) => problem.message)
  return {
    /** A step's problems: those of one field, or with none, those about the step as a whole. */
    step: (id: string, field?: string) => messages((at) => 'step' in at && at.step === id && at.field === field),
    /** Every problem of a step, whichever field it's on. */
    anyOfStep: (id: string) => messages((at) => 'step' in at && at.step === id),
    /** The problems of one input, output or trigger, by its place in its list, or of all of them. */
    item: (list: List, index?: number) => messages((at) => list in at && (index == null || (at as Record<List, number>)[list] === index)),
  }
}

/** Problems as one line of text, for a field's error. */
export const joined = (messages: readonly string[]): string | null => (messages.length ? messages.join('\n') : null)
