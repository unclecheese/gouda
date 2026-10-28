import { decorate } from './decorate.ts'

// GitHub swaps pages in place and redraws parts of them, so the links go back whenever the page changes.
let queued = false
const run = () => {
  queued = false
  decorate(document, location.pathname)
}
const soon = () => {
  if (queued) return
  queued = true
  requestAnimationFrame(run)
}
new MutationObserver(soon).observe(document.body, { childList: true, subtree: true })
window.addEventListener('popstate', soon)
run()
