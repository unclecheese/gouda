import { expect, test } from 'vitest'
import { Semaphore } from './semaphore.ts'

test('never runs more than its limit at once, and drains what queued', async () => {
  const semaphore = new Semaphore(2)
  const signal = new AbortController().signal
  let active = 0
  let peak = 0
  const jobs = Array.from({ length: 6 }, (_, index) =>
    semaphore.use(signal, async () => {
      peak = Math.max(peak, ++active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active--
      return index
    }))
  expect(await Promise.all(jobs)).toEqual([0, 1, 2, 3, 4, 5])
  expect(peak).toBe(2)
})

test('an aborted wait leaves the queue without taking a slot', async () => {
  const semaphore = new Semaphore(1)
  let release!: () => void
  const running = semaphore.use(new AbortController().signal, () => new Promise<void>((resolve) => (release = resolve)))
  const queued = new AbortController()
  const waiting = semaphore.use(queued.signal, async () => 'never')
  queued.abort()
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
  release()
  await running
  expect(await semaphore.use(new AbortController().signal, async () => 'next')).toBe('next')
})

test('a key held to its own limit is passed over without blocking other keys', async () => {
  const semaphore = new Semaphore(4)
  const signal = new AbortController().signal
  let release!: () => void
  const blocked = new Promise<void>((resolve) => (release = resolve))
  const started: string[] = []
  let active = 0
  let peak = 0
  const job = (name: string, key: string, limit: number) => semaphore.use(signal, async () => {
    started.push(name)
    peak = Math.max(peak, ++active)
    await blocked
    active--
  }, { key, limit })
  const jobs = [job('a1', 'a', 1), job('a2', 'a', 1), ...[1, 2, 3, 4].map((n) => job(`b${n}`, 'b', 4))]
  await Promise.resolve()
  expect(started).toEqual(['a1', 'b1', 'b2', 'b3'])
  release()
  await Promise.all(jobs)
  expect(peak).toBe(4)
  expect(started).toContain('a2')
})
