import { afterEach, expect, test, vi } from 'vitest'
import { decorate } from '../src/decorate.ts'
import { goudaUrl, pullAt, pullOfHref } from '../src/pulls.ts'

afterEach(() => {
  document.head.innerHTML = ''
  document.body.innerHTML = ''
})

/** A pull request's header as GitHub's React page draws it, opened by `author`, seen by `me`. */
function prPage(options: { me?: string; author?: string; actionsHidden?: boolean } = {}) {
  if (options.me) document.head.innerHTML = `<meta name="user-login" content="${options.me}">`
  document.body.innerHTML = `
    <div data-component="PageHeader">
      <div data-component="TitleArea"><h1>Add widgets</h1></div>
      <div data-component="PH_Actions" class="${options.actionsHidden ? 'd-none' : ''}"><button>Edit</button><button>Code</button></div>
      <div data-component="PageHeader.Description"><a data-component="Link" href="/${options.author ?? 'octocat'}">${options.author ?? 'octocat'}</a> wants to merge</div>
    </div>
    <div data-component="PageHeader" class="sticky"><div data-component="PH_Actions"></div></div>`
}

const header = () => document.querySelectorAll<HTMLAnchorElement>('a[data-gouda="header"]')

test('a pull request is found in its pages’ paths and in links to them', () => {
  expect(pullAt('/acme/widgets/pull/7')).toEqual({ owner: 'acme', repo: 'widgets', number: 7 })
  expect(pullAt('/acme/my.repo-2/pull/12/files')).toEqual({ owner: 'acme', repo: 'my.repo-2', number: 12 })
  expect(pullAt('/acme/widgets/pulls')).toBeNull()
  expect(pullAt('/acme/widgets/issues/7')).toBeNull()
  expect(pullOfHref('https://github.com/acme/widgets/pull/7')).toEqual({ owner: 'acme', repo: 'widgets', number: 7 })
  expect(pullOfHref('/acme/widgets/pull/7#issuecomment-1')).toEqual({ owner: 'acme', repo: 'widgets', number: 7 })
  expect(pullOfHref('https://example.com/acme/widgets/pull/7')).toBeNull()
  expect(goudaUrl({ owner: 'acme', repo: 'widgets', number: 7 })).toBe('gouda://pull/acme/widgets/7')
})

test('someone else’s pull request has Review in Gouda first among its actions, once however often the page changes', () => {
  prPage({ me: 'ada', author: 'octocat' })
  decorate(document, '/acme/widgets/pull/7')
  decorate(document, '/acme/widgets/pull/7/files')
  expect(header()).toHaveLength(1)
  const [link] = header()
  expect([link!.textContent, link!.getAttribute('href')]).toEqual(['Review in Gouda', 'gouda://pull/acme/widgets/7'])
  expect(link!.parentElement!.firstElementChild).toBe(link)
  expect(link!.closest('.sticky')).toBeNull()
})

test('the user’s own pull request, or one on a page that doesn’t say whose, has Open in Gouda', () => {
  prPage({ me: 'Octocat', author: 'octocat' })
  decorate(document, '/acme/widgets/pull/7')
  expect(header()[0]!.textContent).toBe('Open in Gouda')

  prPage({ author: 'octocat' })
  decorate(document, '/acme/widgets/pull/7')
  expect(header()[0]!.textContent).toBe('Open in Gouda')
})

test('the link follows the page to another pull request, and leaves with it', () => {
  prPage()
  decorate(document, '/acme/widgets/pull/7')
  decorate(document, '/acme/widgets/pull/8')
  expect([...header()].map((link) => link.getAttribute('href'))).toEqual(['gouda://pull/acme/widgets/8'])
  decorate(document, '/acme/widgets/pulls')
  expect(header()).toHaveLength(0)
})

test('with the actions hidden the link sits by the title, and moves to them once they show', () => {
  prPage({ actionsHidden: true })
  decorate(document, '/acme/widgets/pull/7')
  expect(header()[0]!.parentElement!.getAttribute('data-component')).toBe('TitleArea')

  document.querySelector('[data-component="PH_Actions"]')!.classList.remove('d-none')
  decorate(document, '/acme/widgets/pull/7')
  expect(header()).toHaveLength(1)
  expect(header()[0]!.parentElement!.getAttribute('data-component')).toBe('PH_Actions')
})

test('an older page has it among its header actions, and one GitHub has changed past recognising has it over the page', () => {
  document.body.innerHTML = '<div class="gh-header-actions"><button>Edit</button></div>'
  decorate(document, '/acme/widgets/pull/7')
  expect(header()[0]!.parentElement!.className).toBe('gh-header-actions')

  document.body.innerHTML = '<main><h1>Add widgets</h1></main>'
  decorate(document, '/acme/widgets/pull/7')
  expect(header()[0]!.className).toBe('gouda-open gouda-float')
})

test('each pull request in a list has a link beside its title, and a click on it doesn’t open the pull request too', () => {
  const opened = vi.fn()
  document.body.innerHTML = `
    <ul>
      <li><h3><a data-testid="listitem-title-link" href="https://github.com/acme/widgets/pull/7">Add widgets</a></h3></li>
      <li><h3><a data-testid="listitem-title-link" href="https://github.com/acme/widgets/issues/9">An issue</a></h3></li>
    </ul>
    <div class="js-issue-row"><a class="js-navigation-open" href="/acme/gadgets/pull/3">Fix gadgets</a></div>`
  document.querySelector('li')!.addEventListener('click', opened)
  decorate(document, '/pulls')
  decorate(document, '/pulls')
  const rows = [...document.querySelectorAll<HTMLAnchorElement>('a[data-gouda="row"]')]
  expect(rows.map((row) => [row.getAttribute('href'), row.getAttribute('aria-label')])).toEqual([
    ['gouda://pull/acme/widgets/7', 'Open #7 in Gouda'],
    ['gouda://pull/acme/gadgets/3', 'Open #3 in Gouda'],
  ])
  expect(rows[0]!.previousElementSibling!.textContent).toBe('Add widgets')

  rows[0]!.addEventListener('click', (event) => event.preventDefault())
  rows[0]!.click()
  expect(opened).not.toHaveBeenCalled()
})
