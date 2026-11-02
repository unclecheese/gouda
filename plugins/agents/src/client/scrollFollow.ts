const NEAR_BOTTOM = 80
/** How far beyond the view a child is laid out ahead of coming into it. */
const AHEAD = '200% 0px'

export type ScrollFollow = {
  /** Scrolls to the bottom, if the reader is there. */
  follow(): void
  /** Takes the reader to the bottom, and follows what's added there from then on. */
  pin(): void
  dispose(): void
}

const byPosition = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)

/** The height a child with `content-visibility: auto` stands at before it has ever been laid out, if it has one. */
const placeholderOf = (child: Element) => parseFloat(getComputedStyle(child).containIntrinsicHeight?.split(' ').at(-1) ?? '')

/**
 * Keeps a scrolled list where its reader left it. At the bottom, it follows what's added there, and scrolling up
 * leaves it. Scrolled up, what's in view stays put while the children above it change height.
 *
 * Children with `content-visibility: auto` change height when they're first laid out. WebKit lays one out only once
 * it's in view, and after the frame's resize observations, so the shift would be painted before anything could undo
 * it. Children are marked `data-near` two views ahead instead, which the stylesheet lays out, and the scroll is put
 * right in the same task. Measuring happens only then and on resizes, never on scroll, since reading layout while
 * scrolling makes WebKit lay out what's newly in view there and then.
 */
export function followScroll(scroller: HTMLElement, content: HTMLElement): ScrollFollow {
  let pinned = true
  let last = scroller.scrollTop
  const heights = new WeakMap<Element, number>()

  const scrollTo = (top: number) => {
    scroller.scrollTop = top
    last = scroller.scrollTop
  }
  const track = () => {
    const moved = scroller.scrollTop - last
    last = scroller.scrollTop
    if (!moved) return
    const below = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
    pinned = below < 2 || (moved > 0 && below < NEAR_BOTTOM)
  }
  const follow = () => {
    if (pinned) scrollTo(scroller.scrollHeight)
  }

  /**
   * Runs `change`, then scrolls by however much `children`, in order, grew above the view: those wholly above it, and
   * one across its top that had never been laid out, whose growth pushes down everything in view.
   */
  const steady = (children: Element[], change: () => void) => {
    track()
    const edge = scroller.getBoundingClientRect().top
    const before = children.map((child) => {
      const rect = child.getBoundingClientRect()
      return { child, top: rect.top, height: heights.get(child) ?? rect.height }
    })
    change()
    let above = 0
    let drift = 0
    for (const { child, top, height } of before) {
      const after = child.getBoundingClientRect().height
      heights.set(child, after)
      if (after === height) continue
      const was = top - above
      if (was + height <= edge || (was < edge && Math.abs(height - placeholderOf(child)) < 0.5)) drift += after - height
      above += after - height
    }
    if (pinned) follow()
    else if (Math.abs(drift) >= 1) scrollTo(scroller.scrollTop + drift)
  }

  const resized = new ResizeObserver((entries) => {
    const changed = entries.map((entry) => entry.target).filter((child) => heights.has(child)).sort(byPosition)
    for (const { target } of entries) if (!heights.has(target)) heights.set(target, target.getBoundingClientRect().height)
    steady(changed, () => {})
  })
  // Without IntersectionObserver, as in tests, children are left to lay themselves out.
  const near = typeof IntersectionObserver === 'undefined'
    ? null
    : new IntersectionObserver(
      (entries) => {
        for (const entry of entries) if (!entry.isIntersecting) entry.target.removeAttribute('data-near')
        const coming = entries.filter((entry) => entry.isIntersecting).map((entry) => entry.target).sort(byPosition)
        if (coming.length) steady(coming, () => coming.forEach((child) => child.setAttribute('data-near', '')))
      },
      { root: scroller, rootMargin: AHEAD },
    )
  const watch = (child: Element) => {
    resized.observe(child)
    near?.observe(child)
  }
  for (const child of content.children) watch(child)
  const added = new MutationObserver((records) => {
    for (const record of records) for (const node of record.addedNodes) if (node instanceof Element) watch(node)
  })
  added.observe(content, { childList: true })
  scroller.addEventListener('scroll', track, { passive: true })

  return {
    follow,
    pin() {
      pinned = true
      follow()
    },
    dispose() {
      resized.disconnect()
      near?.disconnect()
      added.disconnect()
      scroller.removeEventListener('scroll', track)
    },
  }
}
