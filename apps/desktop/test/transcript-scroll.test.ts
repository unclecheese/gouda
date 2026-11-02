import { afterEach, expect, test, vi } from 'vitest'
import { followScroll } from '@gouda/plugin-agents/client/scrollFollow.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

/**
 * A 500px-tall scroller over children of the given heights, laid out top to bottom, with its ResizeObserver run by
 * `settle` once the heights change.
 */
function layout(heights: number[]) {
  let settle = () => {}
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) {
      settle = callback
    }
    observe() {}
    disconnect() {}
  })
  const scroller = document.createElement('div')
  const content = document.createElement('div')
  scroller.append(content)
  document.body.append(scroller)
  const total = () => heights.reduce((sum, height) => sum + height, 0)
  let scrollTop = 0
  Object.defineProperty(scroller, 'scrollTop', { get: () => scrollTop, set: (top: number) => void (scrollTop = Math.max(0, Math.min(top, total() - 500))) })
  Object.defineProperty(scroller, 'scrollHeight', { get: total })
  Object.defineProperty(scroller, 'clientHeight', { get: () => 500 })
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 800, 500)
  heights.forEach((_, index) => {
    const child = document.createElement('div')
    child.getBoundingClientRect = () => {
      const top = heights.slice(0, index).reduce((sum, height) => sum + height, 0) - scroller.scrollTop
      return new DOMRect(0, top, 800, heights[index]!)
    }
    content.append(child)
  })
  const scrollTo = (top: number) => {
    scroller.scrollTop = top
    scroller.dispatchEvent(new Event('scroll'))
  }
  return { scroller, scrollTo, settle: () => settle(), follow: followScroll(scroller, content) }
}

test('at the end, it follows the content as it grows', () => {
  const heights = [400, 400, 400]
  const { scroller, settle, follow } = layout(heights)
  follow.follow()
  expect(scroller.scrollTop).toBe(700)

  heights.push(300)
  settle()
  expect(scroller.scrollTop).toBe(1000)
})

test('scrolled up, what’s in view stays put as children above it settle their size', () => {
  const heights = [400, 400, 400, 400, 400]
  const { scroller, scrollTo, settle, follow } = layout(heights)
  follow.follow()
  scrollTo(900)

  heights[0] = 1700
  heights[1] = 150
  settle()

  expect(scroller.scrollTop).toBe(900 + 1300 - 250)
})

test('scrolling up a little from the end stops following, and scrolling back down follows again', () => {
  const heights = [400, 400, 400]
  const { scroller, scrollTo, settle, follow } = layout(heights)
  follow.follow()
  scrollTo(670)

  heights.push(300)
  settle()
  expect(scroller.scrollTop).toBe(670)

  scrollTo(950)
  heights.push(300)
  settle()
  expect(scroller.scrollTop).toBe(1300)
})

test('pinning takes the reader back to the end', () => {
  const heights = [400, 400, 400]
  const { scroller, scrollTo, follow } = layout(heights)
  scrollTo(100)
  follow.pin()
  expect(scroller.scrollTop).toBe(700)
})
