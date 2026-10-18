import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { parseNote } from './store.ts'

export type ScopedNotesTarget = {
  /** The folder of the project's Main's notes, or null when the project is gone. */
  mainNotesDir(projectId: string): string | null
  globalContext(): string | null
  setGlobalContext(text: string): void
}

/**
 * Notes once kept for a project or for everywhere, before every note belonged to a worktree. A project's move into its
 * Main, whose notes the project's other worktrees are given; everywhere's included ones join the global context.
 */
export async function migrateScopedNotes(root: string, target: ScopedNotesTarget): Promise<void> {
  const projects = join(root, 'project')
  for (const projectId of await readdir(projects).catch(() => [] as string[])) {
    const to = target.mainNotesDir(projectId)
    if (!to) continue
    const from = join(projects, projectId)
    await mkdir(to, { recursive: true })
    const taken = new Set(await readdir(to))
    for (const name of await readdir(from)) {
      if (!name.endsWith('.md')) continue
      let file = name
      for (let i = 2; taken.has(file); i++) file = `${name.slice(0, -3)}-${i}.md`
      taken.add(file)
      await rename(join(from, name), join(to, file))
    }
  }
  await rm(projects, { recursive: true, force: true })

  const global = join(root, 'global')
  const added: string[] = []
  for (const name of (await readdir(global).catch(() => [] as string[])).sort()) {
    if (!name.endsWith('.md')) continue
    const { meta, body } = parseNote(await readFile(join(global, name), 'utf8'), name.slice(0, -3))
    if (meta.included && body.trim()) added.push(`### ${meta.title}\n${body.trim()}`)
  }
  if (added.length) target.setGlobalContext([target.globalContext() ?? '', ...added].filter(Boolean).join('\n\n'))
  await rm(global, { recursive: true, force: true })
}
