import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library'
import { createSignal, Show } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ContextMenu, type ContextMenuItem } from '@gouda/ui/kit.tsx'

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function mount(items: ContextMenuItem[]) {
  const [open, setOpen] = createSignal(false)
  const [shown, setShown] = createSignal(items)
  render(() => (
    <>
      <button type="button" onClick={() => setOpen(true)}>Opener</button>
      <Show when={open()}>
        <ContextMenu x={0} y={0} items={shown()} onClose={() => setOpen(false)} />
      </Show>
    </>
  ))
  const opener = screen.getByRole('button', { name: 'Opener' })
  const show = () => {
    opener.focus()
    fireEvent.click(opener)
  }
  return { opener, show, setShown, labels: () => screen.getAllByRole('menuitem').map((item) => item.textContent) }
}

test('Tab closes the menu and gives focus back to what opened it', () => {
  const { opener, show } = mount([{ label: 'One', onSelect() {} }, { label: 'Two', onSelect() {} }])
  show()
  expect(document.activeElement?.textContent).toBe('One')
  fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(opener)
})

test('a confirm item arms by itself, not with another of the same name', () => {
  const first = vi.fn()
  const { show, labels } = mount([{ label: 'Delete', confirm: 'Sure?', onSelect: first }, { label: 'Delete', confirm: 'Really?', onSelect() {} }])
  show()
  fireEvent.click(screen.getAllByRole('menuitem')[0]!)
  expect(labels()).toEqual(['Sure?', 'Delete'])
  fireEvent.click(screen.getAllByRole('menuitem')[0]!)
  expect(first).toHaveBeenCalledTimes(1)
})

test('an armed item disarms after three seconds and when the menu closes', () => {
  const onSelect = vi.fn()
  const { show, labels } = mount([{ label: 'Delete', confirm: 'Sure?', onSelect }])
  show()
  fireEvent.click(screen.getByRole('menuitem'))
  expect(labels()).toEqual(['Sure?'])
  vi.advanceTimersByTime(3_100)
  expect(labels()).toEqual(['Delete'])

  fireEvent.click(screen.getByRole('menuitem'))
  fireEvent.keyDown(window, { key: 'Escape' })
  show()
  expect(labels()).toEqual(['Delete'])
  expect(onSelect).not.toHaveBeenCalled()
})

test('a menu handed new items while open starts disarmed', () => {
  const { show, labels, setShown } = mount([{ label: 'Delete', confirm: 'Sure?', onSelect() {} }])
  show()
  fireEvent.click(screen.getByRole('menuitem'))
  setShown([{ label: 'Delete', confirm: 'Sure?', onSelect() {} }])
  expect(labels()).toEqual(['Delete'])
})
