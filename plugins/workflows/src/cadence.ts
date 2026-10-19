// When a schedule trigger runs, shared by the service that runs it and the editor that previews it. Pure,
// and only Intl, so the arithmetic is tested without a clock.
import type { WorkflowTrigger } from './contract.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export type TimeOfDay = { hour: number; minute: number }

/** How often a schedule runs: every so many milliseconds, every day at a time, or every week on a day (0 is Sunday) at a time. */
export type Cadence = { every: number } | { daily: TimeOfDay } | { weekly: TimeOfDay & { day: number } }

/** The `[[triggers]]` keys a schedule names its cadence with, exactly one of them. */
export const CADENCE_KEYS = ['every', 'daily', 'weekly'] as const

export type CadenceKey = (typeof CADENCE_KEYS)[number]

/** Every `[[triggers]]` key that only a schedule has. */
export const SCHEDULE_KEYS = [...CADENCE_KEYS, 'timezone'] as const

export const EVERY_MIN_MS = 15 * MINUTE
export const EVERY_MAX_MS = 7 * DAY

/** The units `every` counts in, by the letter a duration ends with. */
export const EVERY_UNITS = [
  { unit: 'm', ms: MINUTE, noun: 'minute' },
  { unit: 'h', ms: HOUR, noun: 'hour' },
  { unit: 'd', ms: DAY, noun: 'day' },
] as const

/** Weekdays by the three letters `weekly` names them with, Sunday first, as `Date.getDay` counts. */
export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const

/** A length of time in its largest whole unit, such as "15 minutes" or "1 day", in seconds or milliseconds under a whole minute. */
export function durationInWords(ms: number): string {
  const unit = [...EVERY_UNITS].reverse().find((each) => ms % each.ms === 0)
  const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`
  if (unit) return counted(ms / unit.ms, unit.noun)
  return ms % 1000 === 0 ? counted(ms / 1000, 'second') : `${ms}ms`
}

/** What each cadence key takes, in the words a problem, the editor and the drafting prompt use. */
export const CADENCE_FORMS: Record<CadenceKey, string> = {
  every: `a duration such as "30m" or "2h", from ${durationInWords(EVERY_MIN_MS)} to ${durationInWords(EVERY_MAX_MS)}`,
  daily: 'a time such as "09:00"',
  weekly: 'a day and time such as "mon 09:00"',
}

/** A duration such as `"30m"`, `"2h"` or `"1d"`, in milliseconds, or null when it isn't one or is out of range. */
export function parseEvery(text: unknown): number | null {
  const match = typeof text === 'string' ? /^(\d+)([mhd])$/.exec(text) : null
  if (!match) return null
  const ms = Number(match[1]) * EVERY_UNITS.find((each) => each.unit === match[2])!.ms
  return ms >= EVERY_MIN_MS && ms <= EVERY_MAX_MS ? ms : null
}

/** A time such as `"09:00"` on a 24-hour clock, or null when it isn't one. */
export function parseDaily(text: unknown): TimeOfDay | null {
  const match = typeof text === 'string' ? /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text) : null
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null
}

/** A weekday and time such as `"mon 09:00"`, or null when it isn't one. */
export function parseWeekly(text: unknown): (TimeOfDay & { day: number }) | null {
  const match = typeof text === 'string' ? /^(\w{3}) (\S+)$/.exec(text) : null
  const day = match ? WEEKDAYS.indexOf(match[1]!.toLowerCase() as (typeof WEEKDAYS)[number]) : -1
  const time = match && day >= 0 ? parseDaily(match[2]) : null
  return time ? { day, ...time } : null
}

/** A schedule trigger's cadence, or null unless it names exactly one and it reads. */
export function triggerCadence(trigger: WorkflowTrigger): Cadence | null {
  const named = CADENCE_KEYS.filter((key) => trigger[key] !== undefined)
  if (named.length !== 1) return null
  if (named[0] === 'every') {
    const every = parseEvery(trigger.every)
    return every == null ? null : { every }
  }
  if (named[0] === 'daily') {
    const daily = parseDaily(trigger.daily)
    return daily && { daily }
  }
  const weekly = parseWeekly(trigger.weekly)
  return weekly && { weekly }
}

/** Whether Intl knows a timezone by this name. */
export function knownTimezone(timezone: unknown): boolean {
  if (typeof timezone !== 'string' || !timezone.trim()) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

/** The zone this machine's clock is set to, which a schedule without a timezone runs in. */
export const systemTimezone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone

/** The zone a schedule trigger runs in. */
export const triggerTimezone = (trigger: WorkflowTrigger): string => trigger.timezone ?? systemTimezone()

/** How long one round of a cadence lasts, give or take a change of clocks. */
export const cadencePeriod = (cadence: Cadence): number => ('every' in cadence ? cadence.every : 'daily' in cadence ? DAY : 7 * DAY)

const clocks = new Map<string, Intl.DateTimeFormat>()

/** What a zone's clocks read at an instant, written as though that reading were UTC. */
function wallClock(instant: number, timezone: string): number {
  let clock = clocks.get(timezone)
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' })
    clocks.set(timezone, clock)
  }
  const parts = Object.fromEntries(clock.formatToParts(instant).map((part) => [part.type, Number(part.value)]))
  return Date.UTC(parts.year!, parts.month! - 1, parts.day, parts.hour, parts.minute, parts.second)
}

/**
 * The first instant a zone's clocks read `local`, a reading written as though it were UTC. Null when
 * they jump past it. When they go through it twice, the first.
 */
function firstInstant(local: number, timezone: string): number | null {
  const offsets = [local - DAY, local, local + DAY].map((probe) => wallClock(probe, timezone) - probe)
  const matches = offsets.map((offset) => local - offset).filter((instant) => wallClock(instant, timezone) === local)
  return matches.length ? Math.min(...matches) : null
}

/**
 * The first instant after `after` that a cadence runs, in a zone. A time the clocks jump past that day
 * is skipped, and one they go through twice runs at the first. `every` counts from `anchor`, and
 * from `after` without one.
 */
export function nextOccurrence(cadence: Cadence, after: number, timezone: string, anchor = after): number {
  if ('every' in cadence) return anchor + (Math.floor((after - anchor) / cadence.every) + 1) * cadence.every
  const { hour, minute, day } = 'daily' in cadence ? { ...cadence.daily, day: undefined } : cadence.weekly
  const today = Math.floor(wallClock(after, timezone) / DAY) * DAY
  for (let days = 0; days <= 14; days++) {
    const date = today + days * DAY
    if (day !== undefined && new Date(date).getUTCDay() !== day) continue
    const instant = firstInstant(date + hour * HOUR + minute * MINUTE, timezone)
    if (instant !== null && instant > after) return instant
  }
  throw new Error(`Couldn't find when this cadence next runs in ${timezone}`)
}

/** The next `count` instants after `after` that a cadence runs. */
export function nextOccurrences(cadence: Cadence, after: number, timezone: string, count: number, anchor?: number): number[] {
  const instants: number[] = []
  for (let from = after; instants.length < count; from = instants.at(-1)!) instants.push(nextOccurrence(cadence, from, timezone, anchor ?? after))
  return instants
}

/**
 * What a schedule next due at `due` does at `now`: nothing before then, else run the most recent slot up to
 * now and be next due at the first slot after now. A slot overdue by more than a round catches up once for
 * all it missed.
 */
export function dueSlot(cadence: Cadence, timezone: string, due: number, now: number, anchor?: number): { slot: number; catchUp: boolean; next: number } | null {
  if (now < due) return null
  const next = nextOccurrence(cadence, now, timezone, anchor)
  let slot = due
  for (let later = nextOccurrence(cadence, due, timezone, anchor); later < next; later = nextOccurrence(cadence, later, timezone, anchor)) slot = later
  return { slot, catchUp: now - due > cadencePeriod(cadence), next }
}

const pad = (n: number) => String(n).padStart(2, '0')

/** A time of day on a 24-hour clock, such as "09:00". */
export const timeInWords = (time: TimeOfDay): string => `${pad(time.hour)}:${pad(time.minute)}`

/** A cadence as the Workflows section and a run's cause say it, such as "Every day at 09:00". */
export function cadenceInWords(cadence: Cadence): string {
  if ('daily' in cadence) return `Every day at ${timeInWords(cadence.daily)}`
  if ('weekly' in cadence) return `Every ${WEEKDAY_NAMES[cadence.weekly.day]} at ${timeInWords(cadence.weekly)}`
  const words = durationInWords(cadence.every)
  return `Every ${words.startsWith('1 ') ? words.slice(2) : words}`
}

/** An instant as its day and time in a zone, such as "Sun 11 Oct, 09:00". */
export const occurrenceInWords = (instant: number, timezone: string): string =>
  new Intl.DateTimeFormat('en-GB', { timeZone: timezone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(instant)

/** An instant as its weekday and time in a zone, such as "Tue 09:00". */
export const weekdayTimeInWords = (instant: number, timezone: string): string =>
  new Intl.DateTimeFormat('en-GB', { timeZone: timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(instant)

/** An instant as its date and time in a zone, such as "20261011-0900", for naming what it made. */
export function stampInZone(instant: number, timezone: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(instant).map((part) => [part.type, part.value]))
  return `${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}`
}
