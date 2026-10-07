import DOMPurify from 'dompurify'
import { createMemo } from 'solid-js'

/** GitHub's rendered HTML, sanitised. Links open outside the app. */
export function HtmlBody(props: { html: string; onOpen(url: string): void; class?: string }) {
  const html = createMemo(() => DOMPurify.sanitize(props.html))
  const click = (event: MouseEvent) => {
    const link = (event.target as HTMLElement).closest('a')
    if (!link) return
    event.preventDefault()
    if (/^https?:/.test(link.href)) props.onOpen(link.href)
  }
  return <div class={`g-markdown pr-html ${props.class ?? ''}`} innerHTML={html()} onClick={click} />
}

/** The text a person would copy from rendered HTML. */
export function htmlText(html: string): string {
  const div = document.createElement('div')
  div.innerHTML = DOMPurify.sanitize(html)
  return (div.textContent ?? '').trim()
}
