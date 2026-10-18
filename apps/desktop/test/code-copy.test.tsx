import { cleanup, fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { afterEach, expect, test, vi } from 'vitest'
import { Markdown } from '@gouda/plugin-agents/client/markdown.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const TEXT = ['Run these:', '', '```sh', 'runn_staging_app() {', '  echo "$1"', '}', '```', '', 'and `inline code` stays as it is.'].join('\n')

test('each code block has a button that copies it as written, and says so for a moment', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  render(() => <Markdown text={TEXT} />)
  const button = screen.getByRole('button', { name: 'copy' })
  expect(document.querySelectorAll('.code-copy')).toHaveLength(1)

  vi.useFakeTimers({ shouldAdvanceTime: true })
  fireEvent.click(button)
  expect(writeText).toHaveBeenCalledWith('runn_staging_app() {\n  echo "$1"\n}\n')
  await waitFor(() => expect(button.textContent).toBe('copied'))
  vi.advanceTimersByTime(1500)
  expect(button.textContent).toBe('copy')
})

test('a code block’s file paths stay plain, and the button sits beside the code rather than in it', () => {
  render(() => <Markdown text={'```\n/code/alpha/a.ts\n```'} files />)
  expect(document.querySelector('.code-block pre')!.textContent).toBe('/code/alpha/a.ts\n')
  expect(document.querySelector('pre .code-copy')).toBeNull()
  expect(document.querySelector('pre a')).toBeNull()
})
