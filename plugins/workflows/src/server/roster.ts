// A `for-each` step's roster: one entry per item of its list, each with its key, its child run's title
// and the inputs the child gets. Pure, and built whole before any child starts, so a bad list fails
// the step without half-running it.
import { messageOf } from '@gouda/ui/errors.ts'
import type { JsonValue, WorkflowBinding, WorkflowDef, WorkflowStepDef, WorkflowValue } from '../contract.ts'
import { MISSING, readBinding, readPointer, type BindingContext } from './bindings.ts'
import { resolveWorkflowInputs } from './definition.ts'

/** One item's child run: the key that names it, its title, and its inputs. */
export type RosterEntry = { key: string; title: string; inputs: Record<string, WorkflowValue> }

/** How long a child run's title may be. */
export const MAX_TITLE_CHARS = 200

/** `${name}` in a title, where the name is one of its `title_with` bindings. */
export const TITLE_TOKEN_RE = /\$\{([^}]*)\}/g
export const TITLE_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/

/** What is wrong with a title's tokens: one that isn't a name, or a name no binding gives. */
export function titleProblems(label: string, title: string | undefined, names: ReadonlySet<string>): string[] {
  return [...(title ?? '').matchAll(TITLE_TOKEN_RE)].flatMap(([token, name]) => {
    if (!TITLE_NAME_RE.test(name!)) return [`${label} title has invalid token '${token}'`]
    return names.has(name!) ? [] : [`${label} title reads '${name}', which title_with doesn't bind`]
  })
}

const text = (value: JsonValue): string => (typeof value === 'string' ? value : JSON.stringify(value))

/** A key as it names an item: a string with something in it, or a finite number, as text. */
function keyOf(value: JsonValue | typeof MISSING): string | null {
  if (typeof value === 'string') return value.trim() ? value : null
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : null
}

/** A title on one line, cut to MAX_TITLE_CHARS. */
const tidy = (title: string): string => title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS)

/**
 * The roster for `def`'s list, read from the run's values, with `child` the workflow each item runs.
 * Throws naming every problem: no list, a key that is missing, empty or not a string or number, a
 * key two items share, or an item whose title or inputs can't be read.
 */
export function buildRoster(def: WorkflowStepDef, child: WorkflowDef, context: Omit<BindingContext, 'item'>): RosterEntry[] {
  const list = def.items ? readBinding(def.items, context) : MISSING
  if (list === MISSING) throw new Error('There is no list to run over.')
  if (!Array.isArray(list)) throw new Error('The list to run over is not a list.')
  const problems: string[] = []
  const seen = new Map<string, number>()
  const entries = list.flatMap((item, index): RosterEntry[] => {
    const at = `item ${index + 1}`
    const key = keyOf(readPointer(item, def.itemKey ?? ''))
    if (key == null) {
      problems.push(`${at} has no key: ${def.itemKey ? `'${def.itemKey}'` : 'the item'} isn't a string or number with something in it`)
      return []
    }
    const first = seen.get(key)
    if (first != null) {
      problems.push(`${at} has the same key as item ${first}: '${key}'`)
      return []
    }
    seen.set(key, index + 1)
    const scope = { ...context, item }
    try {
      const values: Record<string, string> = {}
      for (const [name, binding] of Object.entries(def.titleWith ?? {})) {
        const value = readBinding(binding, scope)
        if (value === MISSING) throw new Error(`its title's '${name}' is missing`)
        values[name] = text(value)
      }
      const title = tidy((def.title ?? '').replace(TITLE_TOKEN_RE, (_token, name: string) => values[name] ?? ''))
      const bound: Record<string, JsonValue> = {}
      for (const [name, binding] of Object.entries(def.with ?? {})) {
        const value = readBinding(binding as WorkflowBinding, scope)
        if (value !== MISSING) bound[name] = value
      }
      return [{ key, title: title || tidy(`${child.name}: ${key}`), inputs: resolveWorkflowInputs(child, bound) }]
    } catch (error) {
      problems.push(`item '${key}': ${messageOf(error, 'it could not be read').split('\n').join(', ')}`)
      return []
    }
  })
  if (problems.length) throw new Error(`The list can't be run: ${problems.join('; ')}.`)
  return entries
}
