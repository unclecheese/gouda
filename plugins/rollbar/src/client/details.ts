import type { Tone } from '@gouda/ui/kit.tsx'
import type { RollbarItemDetail, RollbarOccurrence, RollbarOccurrenceSummary } from '../contract.ts'

const LEVEL_TONES: Record<string, Tone> = { critical: 'danger', error: 'danger', warning: 'warn', info: 'neutral', debug: 'muted' }

export const levelTone = (level: string | null): Tone => LEVEL_TONES[level ?? ''] ?? 'neutral'

/** `error` as `Error`. */
export const capitalised = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

/** The class and message together, since the class alone is the same on every occurrence of an error. */
export const occurrenceTitle = (occurrence: RollbarOccurrenceSummary): string =>
  [occurrence.exceptionClass, occurrence.message].filter(Boolean).join(': ') || occurrence.kind

/** An error and one occurrence of it as plain text, for an agent or a ticket: the error, its stack, and the request. */
export function errorText(error: RollbarItemDetail, url: string, occurrence: RollbarOccurrence | null): string {
  const lines = [`Rollbar #${error.counter}${error.level ? ` [${error.level}]` : ''} ${error.title}`]
  if (occurrence) {
    lines.push('', occurrenceTitle(occurrence))
    for (const frame of occurrence.frames) {
      lines.push(`  at ${frame.filename}${frame.line == null ? '' : `:${frame.line}`}${frame.method ? ` (${frame.method})` : ''}`)
    }
  }
  const request = occurrence?.request?.url ? [occurrence.request.method, occurrence.request.url].filter(Boolean).join(' ') : null
  const facts = [
    (occurrence?.environment ?? error.environment) && `environment: ${occurrence?.environment ?? error.environment}`,
    occurrence?.codeVersion && `version: ${occurrence.codeVersion}`,
    request && `request: ${request}`,
    occurrence?.context && `context: ${occurrence.context}`,
    error.totalOccurrences != null && `occurrences: ${error.totalOccurrences}`,
    `link: ${occurrence?.url ?? url}`,
  ].filter((fact): fact is string => !!fact)
  return [...lines, '', ...facts].join('\n')
}
