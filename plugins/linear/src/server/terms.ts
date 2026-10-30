import { badRequest } from '@gouda/server/http.ts'

/** What search terms ask of Linear: a filter for each qualifier, the rest as text, and whether one says which states. */
export type Terms = { clauses: Array<Record<string, unknown>>; text: string; stated: boolean }

/** The kinds of state an issue is done in: finished, dropped, or folded into another. */
const CLOSED = ['completed', 'canceled', 'duplicate']
export const ACTIVE = { state: { type: { nin: CLOSED } } }
const STATE_TYPES = new Set(['triage', 'backlog', 'unstarted', 'started', ...CLOSED])
const PRIORITIES: Record<string, number> = { none: 0, urgent: 1, high: 2, medium: 3, normal: 3, low: 4 }
const TOKEN = /([a-z]+):(?:"([^"]*)"|(\S+))|"([^"]*)"|(\S+)/gi
const TEAM_KEY = /^([a-z][a-z0-9]*)-$/i

const named = (value: string) => ({ or: [{ name: { containsIgnoreCase: value } }, { displayName: { eqIgnoreCase: value } }] })
const person = (value: string) => (value === '@me' || value.toLowerCase() === 'me' ? { isMe: { eq: true } } : value.toLowerCase() === 'none' ? { null: true } : named(value))

function isTerm(value: string): Record<string, unknown> {
  const wanted = value.toLowerCase()
  if (wanted === 'open' || wanted === 'active') return ACTIVE
  if (wanted === 'closed' || wanted === 'done') return { state: { type: { in: CLOSED } } }
  if (STATE_TYPES.has(wanted)) return { state: { type: { eq: wanted } } }
  throw badRequest('bad_terms', `is: takes open, closed, triage, backlog, unstarted, started, completed, canceled or duplicate, not “${value}”.`)
}

function priorityTerm(value: string): Record<string, unknown> {
  const wanted = value.toLowerCase()
  const priority = PRIORITIES[wanted] ?? (/^[0-4]$/.test(wanted) ? Number(wanted) : null)
  if (priority == null) throw badRequest('bad_terms', `priority: takes urgent, high, medium, low or none, not “${value}”.`)
  return { priority: { eq: priority } }
}

function cycleTerm(value: string): Record<string, unknown> {
  const wanted = value.toLowerCase()
  if (wanted === 'current' || wanted === 'active') return { cycle: { isActive: { eq: true } } }
  if (wanted === 'next') return { cycle: { isNext: { eq: true } } }
  if (wanted === 'previous' || wanted === 'last') return { cycle: { isPrevious: { eq: true } } }
  if (/^\d+$/.test(wanted)) return { cycle: { number: { eq: Number(wanted) } } }
  return { cycle: { name: { eqIgnoreCase: value } } }
}

function noTerm(value: string): Record<string, unknown> {
  const wanted = value.toLowerCase()
  if (wanted === 'assignee' || wanted === 'cycle' || wanted === 'project') return { [wanted]: { null: true } }
  throw badRequest('bad_terms', `no: takes assignee, cycle or project, not “${value}”.`)
}

/** Each qualifier's filter, and whether it says which states. */
const QUALIFIERS: Record<string, { clause(value: string): Record<string, unknown>; stated?: boolean }> = {
  assignee: { clause: (value) => ({ assignee: person(value) }) },
  creator: { clause: (value) => ({ creator: person(value) }) },
  author: { clause: (value) => ({ creator: person(value) }) },
  label: { clause: (value) => ({ labels: { some: { name: { eqIgnoreCase: value } } } }) },
  state: { clause: (value) => ({ state: { name: { eqIgnoreCase: value } } }), stated: true },
  status: { clause: (value) => ({ state: { name: { eqIgnoreCase: value } } }), stated: true },
  is: { clause: isTerm, stated: true },
  priority: { clause: priorityTerm },
  cycle: { clause: cycleTerm },
  project: { clause: (value) => ({ project: { name: { eqIgnoreCase: value } } }) },
  team: { clause: (value) => ({ team: { or: [{ key: { eqIgnoreCase: value } }, { name: { eqIgnoreCase: value } }] } }) },
  no: { clause: noTerm },
}

/**
 * Reads search terms such as `assignee:@me label:"Tech debt" is:started login`: `assignee:` and `creator:` take @me,
 * none or a name; `label:`, `state:`, `project:` and `team:` a name, quoted when it has spaces; `is:` open, closed or a
 * state's type; `priority:` urgent to low or none; `cycle:` current, next, previous or a number; `no:` assignee, cycle
 * or project. A team's key and a dash, as an identifier starts, such as `ENG-`, is that team's issues. Anything else
 * is text to search titles for. A qualifier with a value it doesn't take is refused.
 */
export function termsOf(query: string): Terms {
  const clauses: Array<Record<string, unknown>> = []
  const text: string[] = []
  let stated = false
  for (const match of query.matchAll(TOKEN)) {
    const qualifier = match[1] && QUALIFIERS[match[1].toLowerCase()]
    const value = match[2] ?? match[3]
    const team = match[5] && TEAM_KEY.exec(match[5])
    if (qualifier && value) {
      clauses.push(qualifier.clause(value))
      stated ||= !!qualifier.stated
    } else if (team) clauses.push({ team: { key: { eqIgnoreCase: team[1] } } })
    else text.push(match[4] ?? match[0])
  }
  return { clauses, text: text.join(' ').trim(), stated }
}
