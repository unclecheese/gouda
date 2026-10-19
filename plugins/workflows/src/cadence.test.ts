import { describe, expect, it } from 'vitest'
import { cadenceInWords, dueSlot, durationInWords, knownTimezone, nextOccurrence, nextOccurrences, occurrenceInWords, parseDaily, parseEvery, parseWeekly, stampInZone, triggerCadence } from './cadence.ts'

const at = (iso: string) => Date.parse(iso)
const iso = (instant: number) => new Date(instant).toISOString()
const MINUTE = 60_000
const HOUR = 60 * MINUTE

describe('reading a cadence', () => {
  it('takes durations from 15 minutes to 7 days, in minutes, hours or days', () => {
    expect(parseEvery('15m')).toBe(15 * MINUTE)
    expect(parseEvery('2h')).toBe(2 * HOUR)
    expect(parseEvery('7d')).toBe(7 * 24 * HOUR)
    expect(parseEvery('168h')).toBe(7 * 24 * HOUR)
    for (const bad of ['14m', '8d', '169h', '30s', '1h30m', '0m', '-1h', 'h', '2 h', 30, undefined]) expect(parseEvery(bad)).toBeNull()
  })

  it('takes a time of day as hours and minutes on a 24-hour clock', () => {
    expect(parseDaily('09:00')).toEqual({ hour: 9, minute: 0 })
    expect(parseDaily('9:05')).toEqual({ hour: 9, minute: 5 })
    expect(parseDaily('23:59')).toEqual({ hour: 23, minute: 59 })
    for (const bad of ['24:00', '12:60', '9', '9am', '09:00:00', 900]) expect(parseDaily(bad)).toBeNull()
  })

  it('takes a weekday by its first three letters, then a time', () => {
    expect(parseWeekly('mon 09:00')).toEqual({ day: 1, hour: 9, minute: 0 })
    expect(parseWeekly('Sun 18:30')).toEqual({ day: 0, hour: 18, minute: 30 })
    for (const bad of ['monday 09:00', 'mon', '09:00', 'mon 25:00', 'xyz 09:00']) expect(parseWeekly(bad)).toBeNull()
  })

  it('reads a trigger’s cadence only when it has exactly one that reads', () => {
    expect(triggerCadence({ on: 'schedule', daily: '09:00' })).toEqual({ daily: { hour: 9, minute: 0 } })
    expect(triggerCadence({ on: 'schedule', every: '30m' })).toEqual({ every: 30 * MINUTE })
    expect(triggerCadence({ on: 'schedule', weekly: 'fri 17:00' })).toEqual({ weekly: { day: 5, hour: 17, minute: 0 } })
    expect(triggerCadence({ on: 'schedule' })).toBeNull()
    expect(triggerCadence({ on: 'schedule', every: '30m', daily: '09:00' })).toBeNull()
    expect(triggerCadence({ on: 'schedule', every: '1m' })).toBeNull()
  })

  it('knows IANA timezones and nothing else', () => {
    expect(knownTimezone('Pacific/Auckland')).toBe(true)
    expect(knownTimezone('UTC')).toBe(true)
    expect(knownTimezone('Mars/Olympus')).toBe(false)
    expect(knownTimezone('')).toBe(false)
    expect(knownTimezone(5)).toBe(false)
  })
})

describe('when a cadence next comes round', () => {
  it('runs daily at the time in the zone, today when it’s still ahead, else tomorrow', () => {
    const daily = { daily: { hour: 9, minute: 0 } }
    expect(iso(nextOccurrence(daily, at('2026-10-10T00:00:00Z'), 'Pacific/Auckland'))).toBe('2026-10-10T20:00:00.000Z')
    expect(iso(nextOccurrence(daily, at('2026-10-10T19:00:00Z'), 'Pacific/Auckland'))).toBe('2026-10-10T20:00:00.000Z')
    expect(iso(nextOccurrence(daily, at('2026-10-10T20:00:00Z'), 'Pacific/Auckland'))).toBe('2026-10-11T20:00:00.000Z')
    expect(iso(nextOccurrence(daily, at('2026-10-10T00:00:00Z'), 'UTC'))).toBe('2026-10-10T09:00:00.000Z')
    expect(iso(nextOccurrence(daily, at('2026-10-10T00:00:00Z'), 'Asia/Kathmandu'))).toBe('2026-10-10T03:15:00.000Z')
  })

  it('runs weekly on the day, this week when it’s still ahead, else next week', () => {
    const monday = { weekly: { day: 1, hour: 9, minute: 0 } }
    expect(iso(nextOccurrence(monday, at('2026-10-11T00:00:00Z'), 'Asia/Kolkata'))).toBe('2026-10-12T03:30:00.000Z')
    expect(iso(nextOccurrence(monday, at('2026-10-12T03:30:00Z'), 'Asia/Kolkata'))).toBe('2026-10-19T03:30:00.000Z')
    expect(iso(nextOccurrence(monday, at('2026-10-12T02:00:00Z'), 'Asia/Kolkata'))).toBe('2026-10-12T03:30:00.000Z')
  })

  it('keeps the local time across a change of clocks', () => {
    const daily = { daily: { hour: 9, minute: 0 } }
    expect(nextOccurrences(daily, at('2026-03-07T00:00:00Z'), 'America/New_York', 3).map(iso)).toEqual([
      '2026-03-07T14:00:00.000Z',
      '2026-03-08T13:00:00.000Z',
      '2026-03-09T13:00:00.000Z',
    ])
  })

  it('skips a day whose clocks jump past the time', () => {
    const early = { daily: { hour: 2, minute: 30 } }
    expect(iso(nextOccurrence(early, at('2026-03-07T12:00:00Z'), 'America/New_York'))).toBe('2026-03-09T06:30:00.000Z')
    expect(iso(nextOccurrence({ weekly: { day: 0, hour: 2, minute: 30 } }, at('2026-09-26T00:00:00Z'), 'Pacific/Auckland'))).toBe('2026-10-03T13:30:00.000Z')
  })

  it('runs once, at the first, on a day whose clocks go through the time twice', () => {
    const early = { daily: { hour: 1, minute: 30 } }
    const first = nextOccurrence(early, at('2026-10-31T12:00:00Z'), 'America/New_York')
    expect(iso(first)).toBe('2026-11-01T05:30:00.000Z')
    expect(iso(nextOccurrence(early, first, 'America/New_York'))).toBe('2026-11-02T06:30:00.000Z')
    expect(iso(nextOccurrence(early, at('2026-11-01T06:00:00Z'), 'America/New_York'))).toBe('2026-11-02T06:30:00.000Z')
  })

  it('runs every so often from the anchor, or from the instant without one', () => {
    const half = { every: 30 * MINUTE }
    expect(iso(nextOccurrence(half, at('2026-10-10T05:00:00Z'), 'UTC'))).toBe('2026-10-10T05:30:00.000Z')
    expect(iso(nextOccurrence(half, at('2026-10-10T05:00:00Z'), 'UTC', at('2026-10-10T00:07:00Z')))).toBe('2026-10-10T05:07:00.000Z')
    expect(iso(nextOccurrence(half, at('2026-10-10T05:07:00Z'), 'UTC', at('2026-10-10T00:07:00Z')))).toBe('2026-10-10T05:37:00.000Z')
    expect(iso(nextOccurrence(half, at('2026-10-10T00:00:00Z'), 'UTC', at('2026-10-10T05:07:00Z')))).toBe('2026-10-10T00:07:00.000Z')
  })

  it('counts every as elapsed time, whatever the clocks do', () => {
    const hourly = { every: HOUR }
    expect(nextOccurrences(hourly, at('2026-03-08T06:00:00Z'), 'America/New_York', 2).map(iso)).toEqual(['2026-03-08T07:00:00.000Z', '2026-03-08T08:00:00.000Z'])
  })
})

describe('a schedule’s slot', () => {
  const daily = { daily: { hour: 9, minute: 0 } }
  const due = at('2026-10-10T09:00:00Z')

  it('isn’t due before its instant', () => {
    expect(dueSlot(daily, 'UTC', due, due - 1)).toBeNull()
  })

  it('runs its slot once due, and is next due at the slot after now', () => {
    expect(dueSlot(daily, 'UTC', due, due + 30_000)).toEqual({ slot: due, catchUp: false, next: at('2026-10-11T09:00:00Z') })
  })

  it('catches up once for every slot missed, as the most recent of them, then resumes from now', () => {
    expect(dueSlot(daily, 'UTC', due, at('2026-10-13T10:00:00Z'))).toEqual({ slot: at('2026-10-13T09:00:00Z'), catchUp: true, next: at('2026-10-14T09:00:00Z') })
    const half = { every: 30 * MINUTE }
    const anchor = at('2026-10-10T00:07:00Z')
    expect(dueSlot(half, 'UTC', at('2026-10-10T00:37:00Z'), at('2026-10-10T05:00:00Z'), anchor)).toEqual({ slot: at('2026-10-10T04:37:00Z'), catchUp: true, next: at('2026-10-10T05:07:00Z') })
  })
})

describe('a cadence in words', () => {
  it('says how often, and at what time on which day', () => {
    expect(cadenceInWords({ every: 15 * MINUTE })).toBe('Every 15 minutes')
    expect(cadenceInWords({ every: 90 * MINUTE })).toBe('Every 90 minutes')
    expect(cadenceInWords({ every: HOUR })).toBe('Every hour')
    expect(cadenceInWords({ every: 2 * HOUR })).toBe('Every 2 hours')
    expect(cadenceInWords({ every: 24 * HOUR })).toBe('Every day')
    expect(cadenceInWords({ every: 3 * 24 * HOUR })).toBe('Every 3 days')
    expect(cadenceInWords({ daily: { hour: 9, minute: 0 } })).toBe('Every day at 09:00')
    expect(cadenceInWords({ weekly: { day: 1, hour: 17, minute: 30 } })).toBe('Every Monday at 17:30')
  })

  it('says a length of time in its largest whole unit, down to milliseconds', () => {
    expect(durationInWords(2 * MINUTE)).toBe('2 minutes')
    expect(durationInWords(HOUR)).toBe('1 hour')
    expect(durationInWords(1000)).toBe('1 second')
    expect(durationInWords(90_000)).toBe('90 seconds')
    expect(durationInWords(50)).toBe('50ms')
  })

  it('names an occurrence by its day and time in the zone', () => {
    expect(occurrenceInWords(at('2026-10-10T20:00:00Z'), 'Pacific/Auckland')).toBe('Sun 11 Oct, 09:00')
  })

  it('stamps an instant with its date and time in the zone, for naming what it made', () => {
    expect(stampInZone(at('2026-10-10T20:05:00Z'), 'Pacific/Auckland')).toBe('20261011-0905')
    expect(stampInZone(at('2026-10-10T00:00:00Z'), 'UTC')).toBe('20261010-0000')
  })
})
