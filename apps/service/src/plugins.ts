import { claudeUsageReader } from '@gouda/server/claude.ts'
import type { ServerPlugin } from '@gouda/server/service.ts'
import { agentsPlugin } from '@gouda/plugin-agents/server/plugin.ts'
import { apiPlugin } from '@gouda/plugin-api/server/plugin.ts'
import { badgesPlugin } from '@gouda/plugin-badges/server/plugin.ts'
import { browserPlugin } from '@gouda/plugin-browser/server/plugin.ts'
import { changesPlugin } from '@gouda/plugin-changes/server/plugin.ts'
import { databasePlugin } from '@gouda/plugin-database/server/plugin.ts'
import { dockerPlugin } from '@gouda/plugin-docker/server/plugin.ts'
import { editorPlugin } from '@gouda/plugin-editor/server/plugin.ts'
import { githubPlugin, PULL_TEXT_CHANNELS } from '@gouda/plugin-github/server/plugin.ts'
import { linearSource } from '@gouda/plugin-linear/server/source.ts'
import { notesPlugin } from '@gouda/plugin-notes/server/plugin.ts'
import { previewPlugin } from '@gouda/plugin-preview/server/plugin.ts'
import { rollbarSource } from '@gouda/plugin-rollbar/server/source.ts'
import { sourcesPlugin } from '@gouda/plugin-sources/server/plugin.ts'
import { terminalPlugin } from '@gouda/plugin-terminal/server/plugin.ts'
import { workflowsPlugin } from '@gouda/plugin-workflows/server/plugin.ts'

export const plugins = (): ServerPlugin[] => {
  const notes = notesPlugin()
  const badges = badgesPlugin({ workflows: { start: (...args) => workflows.start(...args) } })
  const github = githubPlugin({ busy: () => [agents.busy, workflows.busy], badges, turns: () => agents })
  const terminal = terminalPlugin()
  const browser = browserPlugin({ devServers: () => terminal.devServers() })
  const sources = sourcesPlugin({ providers: [linearSource(), rollbarSource()], pullOf: (worktreeId) => github.pullText(worktreeId), pullChannels: PULL_TEXT_CHANNELS })
  const agents = agentsPlugin({
    sections: [github.contextSection, sources.contextSection, ...notes.contextSections],
    tools: [...notes.agentTools, ...github.agentTools, ...terminal.agentTools, ...browser.agentTools, ...sources.agentTools],
    readUsage: (ctx) => claudeUsageReader(ctx.env, () => ctx.settings.get().claudePath),
  })
  const workflows = workflowsPlugin({ github, agents, notes })
  github.offerSteps(workflows)
  terminal.offerSteps(workflows)
  sources.offerSteps(workflows)
  return [agents, changesPlugin({ busy: [agents.busy, workflows.busy] }), terminal, browser, github, notes, sources, dockerPlugin(), editorPlugin({ markers: [github.lineMarkers], terminals: terminal.terminals }), databasePlugin({ workflows }), apiPlugin({ workflows, devServerUrl: (worktreeId) => terminal.devServers()?.status(worktreeId).url ?? null }), previewPlugin(), badges, workflows]
}
