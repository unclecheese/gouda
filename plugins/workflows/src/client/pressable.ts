import type { JSX } from 'solid-js'

/** A list row that acts as a button: clicked, or Enter or Space while it has focus. */
export const pressable = (press: () => void): Pick<JSX.HTMLAttributes<HTMLLIElement>, 'role' | 'tabindex' | 'onClick' | 'onKeyDown'> => ({
  role: 'button',
  tabindex: '0',
  onClick: press,
  onKeyDown: (e) => {
    if (e.key === 'Enter' || e.key === ' ') press()
  },
})
