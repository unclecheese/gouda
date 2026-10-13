import { fireEvent, screen } from '@solidjs/testing-library'

/** What the Changes tool's All view reads under `base`, for a branch that changes nothing against main. */
export const unchangedBranch = (base: string) => ({ [`${base}/branch`]: { base: 'main', mergeBase: 'b0', files: [] } })

/** Shows the uncommitted changes, as clicking Unstaged does. */
export const showUnstaged = () => fireEvent.click(screen.getByRole('tab', { name: 'Unstaged' }))
