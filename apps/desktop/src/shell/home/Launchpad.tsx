import { createSignal, For } from 'solid-js'
import { branchFromName } from '@gouda/core/command/branch-name.ts'
import { useApp } from '../../state/app.tsx'
import { launch, taskName } from '../../state/home.ts'

/** Starts Claude on a new task in a worktree of its own, in the project picked, named for the task. */
export function Launchpad() {
  const app = useApp()
  const [picked, setPicked] = createSignal<string | null>(null)
  const project = () => app.data.projects.find((p) => p.id === (picked() ?? app.project()?.id)) ?? app.data.projects[0]
  const [text, setText] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const prompt = () => text().trim()
  const branch = () => {
    const p = project()
    if (!p || !prompt()) return '…'
    return branchFromName(taskName(prompt(), app.data.worktrees.filter((w) => w.projectId === p.id).flatMap((w) => [w.name, w.branch])))
  }
  const start = () => {
    const p = project()
    if (!p || !prompt() || busy()) return
    setBusy(true)
    launch(app, p, prompt()).then(() => setText(''), app.fail).finally(() => setBusy(false))
  }
  return (
    <section class="home-section" aria-label="Launchpad">
      <div class="home-title">
        <h2>Launchpad</h2>
        <span class="home-rule" />
      </div>
      <div class="home-card launchpad">
        <div class="launchpad-projects" role="group" aria-label="New task in">
          <span>new task in</span>
          <For each={app.data.projects}>
            {(p) => (
              <button type="button" aria-pressed={project()?.id === p.id} onClick={() => setPicked(p.id)}>
                <span class="launchpad-chip-bar" style={{ background: p.colour }} />{p.name}
              </button>
            )}
          </For>
        </div>
        <label class="launchpad-prompt">
          <span aria-hidden="true">›</span>
          <textarea
            rows={2}
            aria-label="Task"
            placeholder="Describe a task and Claude starts on it in a new worktree…"
            value={text()}
            onInput={(event) => setText(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
              event.preventDefault()
              start()
            }}
          />
        </label>
        <div class="launchpad-foot">
          <span class="launchpad-branch">→ {project()?.slug} · {branch()}</span>
          <button type="button" class="launchpad-start" disabled={!prompt() || busy()} onClick={start}>start <span aria-hidden="true">⏎</span></button>
        </div>
      </div>
    </section>
  )
}
