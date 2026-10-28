import { goudaUrl, pullAt, pullOfHref, type Pull } from './pulls.ts'

const MARK = 'data-gouda'
const SVG = 'http://www.w3.org/2000/svg'

/** List rows' title links: GitHub's React lists, then its older ones. */
const ROW_TITLES = 'a[data-testid="listitem-title-link"], .js-issue-row a.js-navigation-open'

/** Gouda's mark, a stair of squares as on its icon. */
function mark(doc: Document): SVGSVGElement {
  const svg = doc.createElementNS(SVG, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('aria-hidden', 'true')
  for (let column = 0; column < 4; column++) {
    for (let row = column; row < 4; row++) {
      const square = doc.createElementNS(SVG, 'rect')
      square.setAttribute('x', String(column * 4))
      square.setAttribute('y', String(row * 4))
      square.setAttribute('width', '3')
      square.setAttribute('height', '3')
      square.setAttribute('rx', '0.5')
      svg.append(square)
    }
  }
  return svg
}

/** A link to the pull request in Gouda. A click on it goes no further, so a row it's in doesn't open the pull request too. */
function link(doc: Document, pull: Pull, kind: string, title: string): HTMLAnchorElement {
  const anchor = doc.createElement('a')
  anchor.setAttribute(MARK, kind)
  anchor.href = goudaUrl(pull)
  anchor.title = title
  anchor.append(mark(doc))
  anchor.addEventListener('click', (event) => event.stopPropagation())
  return anchor
}

/** Whether the pull request on the page is the signed-in user's, when the page says who both are. */
function mine(doc: Document): boolean | null {
  const me = doc.querySelector<HTMLMetaElement>('meta[name="user-login"]')?.content
  const author = doc.querySelector('[data-component="PageHeader.Description"] a[data-component="Link"], .gh-header-meta .author')?.textContent?.trim()
  return me && author ? me.toLowerCase() === author.toLowerCase() : null
}

/** Where the header's link goes: before the pull request's actions, or after its title while those are hidden, or else over the page. */
function headerSpot(doc: Document): { parent: Element; first: boolean; floating: boolean } {
  const header = doc.querySelector('[data-component="PageHeader"]')
  const actions = header?.querySelector('[data-component="PH_Actions"]')
  if (actions && !actions.classList.contains('d-none')) return { parent: actions, first: true, floating: false }
  const title = header?.querySelector('[data-component="TitleArea"]')
  if (title) return { parent: title, first: false, floating: false }
  const older = doc.querySelector('.gh-header-actions')
  if (older) return { parent: older, first: true, floating: false }
  return { parent: doc.body, first: false, floating: true }
}

function decorateHeader(doc: Document, pull: Pull | null): void {
  const shown = doc.querySelector<HTMLAnchorElement>(`a[${MARK}="header"]`)
  const spot = pull && headerSpot(doc)
  if (shown && pull && spot && shown.getAttribute('href') === goudaUrl(pull) && shown.parentElement === spot.parent) return
  shown?.remove()
  if (!pull || !spot) return
  const review = mine(doc) === false
  const label = review ? 'Review in Gouda' : 'Open in Gouda'
  const anchor = link(doc, pull, 'header', review ? `Check #${pull.number} out in Gouda to review it, or open its worktree there` : `Open #${pull.number}’s worktree in Gouda`)
  anchor.className = spot.floating ? 'gouda-open gouda-float' : 'gouda-open'
  anchor.append(doc.createTextNode(label))
  if (spot.first) spot.parent.prepend(anchor)
  else spot.parent.append(anchor)
}

function decorateRows(doc: Document): void {
  for (const title of doc.querySelectorAll<HTMLAnchorElement>(ROW_TITLES)) {
    const pull = pullOfHref(title.getAttribute('href') ?? '')
    if (!pull) continue
    const next = title.nextElementSibling
    if (next?.getAttribute(MARK) === 'row' && next.getAttribute('href') === goudaUrl(pull)) continue
    if (next?.getAttribute(MARK) === 'row') next.remove()
    const anchor = link(doc, pull, 'row', `Open #${pull.number} in Gouda`)
    anchor.className = 'gouda-row'
    anchor.setAttribute('aria-label', anchor.title)
    title.after(anchor)
  }
}

/**
 * Adds Gouda's links to a GitHub page at `path`: one in a pull request's header, and one beside each pull request in a
 * list. It changes nothing when they're already there, so it can run on every change GitHub makes to the page.
 */
export function decorate(doc: Document, path: string): void {
  decorateHeader(doc, pullAt(path))
  decorateRows(doc)
}
