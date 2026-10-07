import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ConfirmButton } from '@gouda/ui/kit.tsx'

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function mount(props: { skipConfirm?: boolean } = {}) {
  const onConfirm = vi.fn()
  render(() => <ConfirmButton confirmLabel="Remove container?" onConfirm={onConfirm} {...props}>Remove</ConfirmButton>)
  return { onConfirm, button: () => screen.getByRole('button') }
}

test('the first press arms, a second press within three seconds confirms', () => {
  const { onConfirm, button } = mount()
  fireEvent.click(button())
  expect(button().textContent).toBe('Remove container?')
  expect(onConfirm).not.toHaveBeenCalled()
  vi.advanceTimersByTime(2_500)
  fireEvent.click(button())
  expect(onConfirm).toHaveBeenCalledTimes(1)
  expect(button().textContent).toBe('Remove')
})

test('waiting, blurring or pressing Escape disarms without confirming', () => {
  const { onConfirm, button } = mount()
  fireEvent.click(button())
  vi.advanceTimersByTime(3_100)
  expect(button().textContent).toBe('Remove')

  fireEvent.click(button())
  fireEvent.blur(button())
  expect(button().textContent).toBe('Remove')

  fireEvent.click(button())
  fireEvent.keyDown(button(), { key: 'Escape' })
  expect(button().textContent).toBe('Remove')
  expect(onConfirm).not.toHaveBeenCalled()
})

test('skipConfirm acts on the first press', () => {
  const { onConfirm, button } = mount({ skipConfirm: true })
  fireEvent.click(button())
  expect(onConfirm).toHaveBeenCalledTimes(1)
})
