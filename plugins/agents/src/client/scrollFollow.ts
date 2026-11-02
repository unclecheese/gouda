const NEAR_BOTTOM = 80

export type ScrollFollow = {
  /** Scrolls to the bottom, if the reader is there. */
  follow(): void
  /** Takes the reader to the bottom, and follows what's added there from then on. */
  pin(): void
  dispose(): void
}

/**
 * Keeps a scrolled list where its reader left it. At the bottom, it follows what's added there, and scrolling up
 * leaves it. Scrolled up, what's in view stays put while the children above it change height, as turns do when
 * they're first laid out on coming into view. This does the anchoring itself, since WebKit has none of its own.
 */
export function followScroll(scroller: HTMLElement, content: HTMLElement): ScrollFollow {
  let pinned = true
  let last = scroller.scrollTop
  let anchor: { child: Element; offset: number } | null = null

  const edge = () => scroller.getBoundingClientRect().top
  const scrollTo = (top: number) => {
    scroller.scrollTop = top
    last = scroller.scrollTop
  }
  /** Notes the first child still in view at the top, and how far below the top it starts. */
  const remember = () => {
    const children = content.children
    const top = edge()
    let low = 0
    let high = children.length - 1
    let found: Element | null = null
    while (low <= high) {
      const middle = (low + high) >> 1
      if (children[middle]!.getBoundingClientRect().bottom > top) {
        found = children[middle]!
        high = middle - 1
      } else low = middle + 1
    }
    anchor = found && { child: found, offset: found.getBoundingClientRect().top - top }
  }
  const onScroll = () => {
    const moved = scroller.scrollTop - last
    last = scroller.scrollTop
    if (moved) {
      const below = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
      pinned = below < 2 || (moved > 0 && below < NEAR_BOTTOM)
    }
    remember()
  }
  const follow = () => {
    if (pinned) scrollTo(scroller.scrollHeight)
  }
  const resized = new ResizeObserver(() => {
    if (pinned) return follow()
    if (!anchor?.child.isConnected) return
    const drift = anchor.child.getBoundingClientRect().top - edge() - anchor.offset
    if (Math.abs(drift) >= 1) scrollTo(scroller.scrollTop + drift)
  })
  resized.observe(content)
  scroller.addEventListener('scroll', onScroll, { passive: true })

  return {
    follow,
    pin() {
      pinned = true
      anchor = null
      follow()
    },
    dispose() {
      resized.disconnect()
      scroller.removeEventListener('scroll', onScroll)
    },
  }
}
