import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { createMemo } from 'solid-js'

/**
 * Someone else's Markdown as safe HTML. Images and media become links to them, so nothing loads from
 * the page, and nothing styles it.
 */
export function safeMarkdown(text: string): string {
  const html = marked.parse(text, { async: false, gfm: true, breaks: true }) as string
  const safe = DOMPurify.sanitize(html, {
    ALLOW_DATA_ATTR: false,
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'video', 'audio', 'source', 'picture', 'svg', 'math'],
    FORBID_ATTR: ['style', 'srcset'],
  })
  // A template's content is inert, so its images aren't fetched while they're swapped out.
  const template = document.createElement('template')
  template.innerHTML = safe
  for (const image of template.content.querySelectorAll('img')) {
    const src = image.getAttribute('src') ?? ''
    const link = document.createElement('a')
    link.textContent = image.getAttribute('alt')?.trim() || src
    if (/^https?:/i.test(src)) link.setAttribute('href', src)
    image.replaceWith(link)
  }
  return template.innerHTML
}

/** Rendered Markdown whose links open outside the app. */
export function Markdown(props: { text: string; onOpen(url: string): void }) {
  const html = createMemo(() => safeMarkdown(props.text))
  const click = (event: MouseEvent) => {
    const link = (event.target as HTMLElement).closest('a')
    if (!link) return
    event.preventDefault()
    const href = link.getAttribute('href') ?? ''
    if (/^https?:/i.test(href)) props.onOpen(href)
  }
  return <div class="g-markdown lin-markdown" innerHTML={html()} onClick={click} />
}
