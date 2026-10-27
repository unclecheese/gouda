// gh stack keeps its file in the git folder of the checkout it runs in, so run in a linked worktree it writes one
// there. Gouda keeps the one in the folder every worktree shares, and gathers the others into it.
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const STACK_FILE = 'gh-stack'

type Stack = { id?: unknown; branches?: unknown }
type File = Record<string, unknown> & { stacks?: unknown }

const stacksOf = (file: File): Stack[] => (Array.isArray(file.stacks) ? file.stacks : [])
const branchesOf = (stack: Stack): string[] =>
  Array.isArray(stack.branches) ? stack.branches.flatMap((member: { branch?: unknown }) => (typeof member?.branch === 'string' ? [member.branch] : [])) : []

/**
 * `newer`'s stacks, then each of `older`'s that neither has the id of one of them nor stacks a branch they do. The
 * rest of the file is `newer`'s. Throws when either isn't JSON.
 */
export function mergeStackFiles(newer: string, older: string): string {
  const kept = JSON.parse(newer) as File
  const other = JSON.parse(older) as File
  const stacks = [...stacksOf(kept)]
  const ids = new Set(stacks.flatMap((stack) => (stack.id == null ? [] : [String(stack.id)])))
  const branches = new Set(stacks.flatMap(branchesOf))
  for (const stack of stacksOf(other)) {
    if ((stack.id != null && ids.has(String(stack.id))) || branchesOf(stack).some((branch) => branches.has(branch))) continue
    stacks.push(stack)
    if (stack.id != null) ids.add(String(stack.id))
    for (const branch of branchesOf(stack)) branches.add(branch)
  }
  return `${JSON.stringify({ ...other, ...kept, stacks }, null, 2)}\n`
}

/**
 * Moves the stack file in a worktree's own git folder, `own`, into the shared one, `shared`. A copy of the shared
 * file is dropped, and one with stacks of its own is merged in, the file written last winning where they disagree.
 * Throws when either file isn't JSON, leaving both as they were.
 */
export async function gatherStackFile(shared: string, own: string): Promise<void> {
  const home = join(shared, STACK_FILE)
  const left = join(own, STACK_FILE)
  const stranded = await readFile(left, 'utf8').catch(() => null)
  if (stranded == null) return
  const text = await readFile(home, 'utf8').catch(() => null)
  if (text == null) {
    JSON.parse(stranded)
    await writeFile(home, stranded)
  } else if (text !== stranded) {
    const [mine, theirs] = await Promise.all([stat(left), stat(home)])
    await writeFile(home, mine.mtimeMs >= theirs.mtimeMs ? mergeStackFiles(stranded, text) : mergeStackFiles(text, stranded))
  }
  await rm(left, { force: true })
}
