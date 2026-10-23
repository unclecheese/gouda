// Pull requests stacked by hand: each one's base the branch of another open one, down to a trunk.
import type { StackCandidate } from '../contract.ts'

/** An open pull request as a chain needs it: its number and title, and the branches it merges from and into. */
export type ChainPull = { number: number; title: string; branch: string; base: string }

const MAX_LINKS = 50

/**
 * The chain of open pull requests `top` builds on, bottom first and ending with `top`: each one's base is the branch of
 * the one below, down to `trunk` or a branch no open pull request comes from. Null when `top` builds on no other.
 */
export async function pullChain(top: ChainPull, from: (branch: string) => Promise<ChainPull | null>, trunk: string): Promise<StackCandidate | null> {
  const chain = [top]
  let base = top.base
  while (base !== trunk && chain.length < MAX_LINKS) {
    const next = await from(base)
    if (!next || chain.some((pull) => pull.number === next.number)) break
    chain.unshift(next)
    base = next.base
  }
  return chain.length > 1 ? { trunk: base, members: chain.map(({ branch, number, title }) => ({ branch, pr: number, title })) } : null
}
