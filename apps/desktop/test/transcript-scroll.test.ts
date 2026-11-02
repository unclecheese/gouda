import { afterEach, expect, test, vi } from 'vitest'
import { followScroll } from '@gouda/plugin-agents/client/scrollFollow.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

const PLACEHOLDER = 400

/**
 * A 500px-tall scroller over children laid out top to bottom. A child given as `{ laidOut }` stands at the placeholder
 * height until it's marked `data-near`, as a turn with `content-visibility: auto` does. `resize` runs the
 * ResizeObserver for the children it names, and `approach` the IntersectionObserver for the children coming near.
 */
function layout(children: Array<number | { laidOut: number }>) {
  let resized: (entries: Array<{ target: Element }>) => void = () => {}
  let near: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void = () => {}
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: typeof resized) {
      resized = callback
    }
    observe() {}
    disconnect() {}
  })
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof near) {
      near = callback
    }
    observe() {}
    disconnect() {}
  })
  const scroller = document.createElement('div')
  const content = document.createElement('div')
  scroller.append(content)
  document.body.append(scroller)
  const elements = children.map(() => content.appendChild(document.createElement('div')))
  const heights = children.map((child, index) =>
    typeof child === 'number' ? () => child : () => (elements[index]!.hasAttribute('data-near') ? child.laidOut : PLACEHOLDER))
  const sizes = heights.map((height) => height())
  const total = () => elements.reduce((sum, _, index) => sum + heights[index]!(), 0)
  const topOf = (index: number) => elements.slice(0, index).reduce((sum, _, i) => sum + heights[i]!(), 0)
  let scrollTop = 0
  Object.defineProperty(scroller, 'scrollTop', { get: () => scrollTop, set: (top: number) => void (scrollTop = Math.max(0, Math.min(top, total() - 500))) })
  Object.defineProperty(scroller, 'scrollHeight', { get: total })
  Object.defineProperty(scroller, 'clientHeight', { get: () => 500 })
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 800, 500)
  elements.forEach((element, index) => {
    element.getBoundingClientRect = () => new DOMRect(0, topOf(index) - scroller.scrollTop, 800, heights[index]!())
  })
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element) =>
    ({ containIntrinsicHeight: typeof children[elements.indexOf(element as HTMLDivElement)] === 'number' ? 'none' : `auto ${PLACEHOLDER}px` }) as CSSStyleDeclaration)
  const follow = followScroll(scroller, content)
  resized(elements.map((target) => ({ target })))
  return {
    scroller,
    follow,
    scrollTo(top: number) {
      scroller.scrollTop = top
      scroller.dispatchEvent(new Event('scroll'))
    },
    /** Sets fixed children's heights, then tells the observer about the ones that changed. */
    resize(next: Record<number, number>) {
      for (const [index, height] of Object.entries(next)) heights[Number(index)] = () => height
      const changed = elements.filter((_, index) => heights[index]!() !== sizes[index])
      elements.forEach((_, index) => (sizes[index] = heights[index]!()))
      resized(changed.map((target) => ({ target })))
    },
    approach(...indexes: number[]) {
      near(indexes.map((index) => ({ target: elements[index]!, isIntersecting: true })))
      elements.forEach((_, index) => (sizes[index] = heights[index]!()))
    },
    near: (index: number) => elements[index]!.hasAttribute('data-near'),
  }
}

test('at the end, it follows the content as it grows', () => {
  const { scroller, follow, resize } = layout([400, 400, 400])
  follow.follow()
  expect(scroller.scrollTop).toBe(700)

  resize({ 2: 700 })
  expect(scroller.scrollTop).toBe(1000)
})

test('scrolled up, what’s in view stays put as children above it change height', () => {
  const { scroller, follow, scrollTo, resize } = layout([400, 400, 400, 400, 400])
  follow.follow()
  scrollTo(900)

  resize({ 0: 1700, 1: 150 })

  expect(scroller.scrollTop).toBe(900 + 1300 - 250)
})

test('a turn coming near is laid out ahead of view, and the scroll is put right at once for the ones above it', () => {
  const { scroller, follow, scrollTo, approach, near } = layout([{ laidOut: 1500 }, { laidOut: 200 }, 400, 400, 400, 400])
  follow.follow()
  scrollTo(900)

  approach(0, 1)

  expect([near(0), near(1)]).toEqual([true, true])
  expect(scroller.scrollTop).toBe(900 + 1100 - 200)
})

test('a turn across the top that’s laid out for the first time keeps what’s below it in view where it was', () => {
  const { scroller, follow, scrollTo, approach } = layout([400, { laidOut: 1200 }, 400, 400, 400])
  follow.follow()
  scrollTo(600)

  approach(1)

  expect(scroller.scrollTop).toBe(600 + 800)
})

test('a laid-out turn across the top that grows, as one streaming does, stays where it is', () => {
  const { scroller, follow, scrollTo, resize } = layout([400, 900, 400, 400])
  follow.follow()
  scrollTo(600)

  resize({ 1: 1400 })

  expect(scroller.scrollTop).toBe(600)
})

test('scrolling up a little from the end stops following, and scrolling back down follows again', () => {
  const { scroller, follow, scrollTo, resize } = layout([400, 400, 400])
  follow.follow()
  scrollTo(670)

  resize({ 2: 700 })
  expect(scroller.scrollTop).toBe(670)

  scrollTo(950)
  resize({ 2: 1000 })
  expect(scroller.scrollTop).toBe(1300)
})

test('a scroll up that hasn’t been heard yet still stops the end being followed', () => {
  const { scroller, follow, resize } = layout([400, 400, 400, 400])
  follow.follow()
  scroller.scrollTop = 1000

  resize({ 0: 900 })

  expect(scroller.scrollTop).toBe(1500)
})

test('pinning takes the reader back to the end', () => {
  const { scroller, scrollTo, follow } = layout([400, 400, 400])
  scrollTo(100)
  follow.pin()
  expect(scroller.scrollTop).toBe(700)
})
