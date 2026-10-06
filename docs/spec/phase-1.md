# Gouda — Phase 1 spec

Get the basics working end to end: add a project, spin up worktrees, run Claude sessions in them, see changes, open a terminal, connect GitHub. Everything else in the design gets a placeholder button.

Design: `Gouda.html` and `DESIGN.md`. Code source: acorn (`~/Projects/acorn` @ `4311a678e`), with domain logic from agent-thing (`~/Projects/agent-thing`) where acorn's model doesn't fit.

## Decisions

| | Decision |
|---|---|
| Stack | acorn's: Tauri v2 shell, SolidJS renderer, Node service |
| Sessions | Structured transcript over ACP (`@agentclientprotocol/claude-agent-acp`), custom UI. Raw PTY lives in the Terminal tool |
| Model | Project → worktree → sessions, per the design. No workspaces, no tasks |
| Agents | Claude only. Keep acorn's harness seam so Codex can slot in later |
| agent-thing | Replaced. No data import in phase 1 |
| Licence | Copying from acorn is approved by the owner |

## Architecture

acorn's runtime minus the multi-node machinery. One machine, one user, so no fleet, no pairing, no device tokens, no TLS, no custody broker, no TUI/CLI.

```
Tauri shell (Rust)    window, app:// scheme, menus, dialogs, keychain, supervises service
  └─ Node service     Hono on 127.0.0.1:<ephemeral>, /v1 + /v1/events WebSocket
                      SQLite, git/worktrees, ACP agent processes, PTYs, GitHub client
Renderer (SolidJS)    app://gouda, talks to the service with a per-launch bearer token
```

- The shell starts the service with the bundled Node runtime (acorn's `node-runtime.json` approach), reads the port + token from its stdout handshake, and hands both to the renderer via a Tauri command. Restart with bounded backoff, as acorn's helper does.
- Plugins are compiled in only. Keep acorn's `client/` · `server/` · `contract/` split per plugin so panels port with minimal surgery. Drop loaded plugins, remote trees, frames, and the kit's terminal-rendering constraints.
- Storage: SQLite via drizzle in `~/Library/Application Support/Gouda/`. Core tables in `gouda.sqlite`; copied plugins keep their own DB file and migration chain, as in acorn. Filenames must not collide with agent-thing's `state.json` / `sessions.json` / `mirror.json`.
- GitHub token is stored encrypted (acorn's `secretBox`), with the key in the macOS keychain.

### Repo layout

```
apps/desktop/        src-tauri/ (Rust shell) · src/client/ (renderer)
apps/service/        Node service entry and composition root
packages/protocol/   wire contracts, route builders, event channels
packages/server/     Hono server, auth, storage, core services (projects, worktrees, git)
packages/ui/         kit + tokens + diff toolkit (from client-core/src/kit)
packages/plugin-api/ trimmed host surface for compiled plugins
plugins/agents/      ACP driver, sessions, transcript, composer
plugins/changes/     Changes tool
plugins/terminal/    Terminal tool
plugins/github/      device-flow auth, PR mirror (panel UI comes later)
plugins/*-stub/      not needed; placeholders live in the shell
```

pnpm + turbo, TypeScript source consumed through exports maps, `.ts` extension imports, vitest, oxlint. Same as acorn.

### Copy strategy

1. Copy the acorn packages listed below wholesale, then delete what isn't used. It's easier to remove than to rebuild.
2. Rename `acorn` → `gouda` throughout: package scope, `window.acorn`, the `app://` scheme, env vars (`ACORN_*` → `GOUDA_*`), and the data dir.
3. Rip out every workspace and task reference and replace it with project/worktree/session (see Data model). This is the bulk of the surgery in `server`, `protocol`, and the copied plugins.
4. Keep a `PROVENANCE.md` that records the acorn commit each package was copied from, so later ports can diff against upstream.

| From acorn | To | Keep | Drop |
|---|---|---|---|
| `apps/desktop/src-tauri` | same | window, scheme, dialogs, keychain, service supervision | child webviews, plugin scheme, updater, Windows |
| `apps/desktop/src/client` | same | app bootstrap, startup guard, query client | fleet gate, node switcher, workspace UI |
| `packages/custody` | — | process supervision bits, moved into the shell or service | broker, fleet, tokens, pins |
| `packages/node-core` | `packages/server` | Hono server, sqlite/drizzle, migrations, git + worktree service, events, secretBox | enrollment, pairing, TLS, MCP server, workspaces/tasks, loaded plugin host |
| `packages/protocol` | same | route/event types | node/fleet/enrollment contracts |
| `packages/client-core/src/kit` | `packages/ui` | components, diff toolkit, keys, Markdown, Timeline | terminal-host rendering paths |
| `plugins/agents` | same | `drivers/acp*`, `claudeHarness`, `harness`, `jsonRpcProcess`, `formElicitation`, sessions store, normalized events, transcript + composer UI, `fake.ts` for tests | Codex, delegation, workflows, MCP server store, webhooks, pricing, agent center |
| `plugins/changes` | same | pane, model, diff, commit modal | review notes, generate-commit-message (for now) |
| `plugins/terminal` | same | PTY runtime, xterm pane, replay | tmux, profiles beyond a plain login shell |
| `plugins/github` | same | device flow, token storage, repo + PR mirror for linked repos | import wizard, review UI (phase 2) |

From agent-thing (`src/core`, pure and tested, port with tests):

- `command/template.ts`, `command/ref-safety.ts`: worktree command templates and branch-name safety
- `create-flow/branch-name.ts`, `branches/base-choices.ts`: new-worktree dialog
- `colour/allocate.ts`: project tile colours
- `worktree-service.ts` logic (from `src/main`): default and overridable create/remove commands, dirty check, prune
- `board/derive.ts`: reference for PR-state grouping (see Sidebar groups; ours is simpler)

## Data model

```
Project   id, name, slug, repoPath, colour, githubRepo?, defaultBranch, order, createdAt
Worktree  id, projectId, name, branch, path, isPrimary, archivedAt?, prNumber?, createdAt, order
Session   id, worktreeId, title, harness ('claude'), acpSessionId?, state, createdAt, order, closedAt?
Event     sessionId, seq, kind, payload, at     (acorn's normalized transcript events)
```

- `state`: `running | needs_input | idle | error`.
- Each project gets one primary worktree for its repo checkout (`isPrimary`, `path = repoPath`). It can't be archived.
- A worktree's PR link comes from the GitHub mirror (branch → open/merged PR on `githubRepo`); `prNumber` caches it.

## Features

### Shell and layout

Build the layout from `DESIGN.md` exactly: title bar, projects rail, sections rail, sidebar, main, tools rail, footer. Arctic theme only; set the tokens up as CSS custom properties so the alternate themes are just a value swap later. JetBrains Mono bundled.

- **Title bar:** traffic lights, sidebar toggle (collapses the projects rail per the design's collapsed mode, including the hover project menu), breadcrumb `gouda / project / worktree`. `⌘K jump to…` and the bell are placeholders.
- **Footer:** branch, git status dot and text, ahead/behind for the selected worktree. Live from the service's git status reads (acorn's coalesced `worktree:status-changed`).
- **Settings:** a minimal sheet with GitHub connect/disconnect, the `claude` path (auto-detected from PATH, overridable), and worktree command overrides. Opened from the sidebar cog and the app menu (`⌘,`).

### Projects

- **Add project:** native folder picker → must be a git repo → name defaults to folder name; `githubRepo` parsed from the `origin` remote; colour allocated. Available from the rail `+` tile and the collapsed-mode menu.
- Projects rail tiles: initials, colour bar, `warn` dot when any session in the project needs input. Click selects; drag to reorder.
- Remove project (context menu): forgets it, touches nothing on disk.

### Worktrees

- **New worktree** (sidebar pencil-square button): name → branch (slugged, ref-safe), base branch (default branch preselected). Runs the create command template, then the project's optional `postCreateCommand`. Default path: `<repoPath>/../<repo>.worktrees/<branch>`, overridable by template.
- The row shows straight away in a provisioning state, and shows the error and log if creation fails.
- **Archive:** stops the worktree's sessions and terminals, removes the git worktree (blocks if dirty unless confirmed), and keeps the row and transcripts. Archived rows show in the Archived group and in the Archive section.
- **Sidebar groups** (My Work):
  - *In progress*: no PR, or a draft PR
  - *Awaiting feedback*: an open, non-draft PR
  - *Merged*: PR merged; the row stays until archived
  - *Archived*: `archivedAt` set
  - Without GitHub connected, everything that isn't archived is In progress.
- **Row:** status bar, name, tag (`RUNNING` / `NEEDS INPUT`), `#PR · activity`, status dot. The worktree's state is the highest-priority state across its sessions (needs_input > error > running > idle), per agent-thing's `mergeAgentStates`.
- **Reviews** segment: placeholder ("coming soon" empty state).

### Sessions

- **New** (filled button in the main header, `⌘T`): starts a Claude session via ACP in the worktree's path and opens it as a tab. Multiple tabs per worktree; close with `⌘W`. Tabs show a status dot and title (Claude's title once it has one).
- **Transcript:** rendered from normalized events per `DESIGN.md`: timestamp gutter, `YOU` / `CLAUDE` labels, user prompt cards, tool-call lists, todos, streamed text, inline diffs where acorn's normalizer provides them.
- **Needs input:** ACP permission requests and elicitations render as the needs-input card with numbered options (keys 1–9 answer). The session goes to `needs_input` and the row, tile, and tab all reflect it.
- **Composer:** multi-line, `⏎` sends, `⇧⏎` newline, `esc` interrupts a running turn (ACP cancel). `attach` is a placeholder.
- **State:** `running` while a turn is in flight, `needs_input` on a permission/elicitation, `idle` on turn end, `error` on a driver failure (with acorn's diagnostics in the transcript).
- **Restart behaviour:** transcripts persist. After an app restart, sessions come back `idle` and resume through ACP `loadSession` on the next prompt. Mid-turn work is lost on quit; warn on quit when any session is running.
- **Usage meter:** port acorn's `usage/` (Claude plan usage) if it comes across cleanly; otherwise render it as a placeholder.

### Tools rail

| Tool | Phase 1 |
|---|---|
| Agent | Live. Shows the session transcript in the main panel (default) |
| Changes | Live. acorn's Changes pane against the worktree: file list, diff, stage, commit |
| Terminal | Live. Login shell PTY cwd'd to the worktree; multiple terminals per worktree |
| Pull request | Placeholder |
| Notes | Placeholder |
| Context | Placeholder |
| Editor | Placeholder |
| Database | Placeholder |
| API | Placeholder |

Placeholder means it looks right: correct icon and tooltip, and an empty state saying it's coming.

### Sections rail

- **Archive:** live; lists archived worktrees across the current project, with restore (recreates the worktree from the branch) and delete.
- **GitHub, Docker, Workflows:** placeholders.

### GitHub

- Device flow using acorn's client ID `Ov23liRC5Y5yDF7BTSeg`, overridable via `GITHUB_CLIENT_ID`.
- Mirror open and recently merged PRs for each project's `githubRepo`, on a schedule plus on focus.
- Drives the branch pill, the `#PR ↗` link (opens in the browser), and the sidebar groups.

### Main header

Worktree name, branch pill, `#PR ↗`, usage meter, `new` button. The dev server pill is a placeholder.

## Out of scope (phase 1)

GitHub panel and review flow, Reviews tab, Docker, Workflows, ⌘K palette, notifications, Pull request / Notes / Context / Editor / Database / API tools, attachments, alternate themes, adopting worktrees that already exist on disk, importing agent-thing data, Codex, code signing and packaging, auto-update.

## Testing

- vitest for server services (worktree create/archive against temp repos, git status, grouping) and every ported agent-thing module, with its tests.
- Agents plugin tested against acorn's `fake.ts` driver: state transitions, permission round-trip, resume.
- Renderer component tests for the sidebar grouping, row states, needs-input card, and composer keys.
- Manual smoke: add a real repo, create a worktree, run a Claude session through a permission prompt, commit from Changes, open a terminal, connect GitHub and see a PR link appear.

## Milestones

1. **Skeleton:** repo, Tauri shell, service handshake, empty layout matching the design, all placeholders in place.
2. **Projects and worktrees:** add project, create/archive worktree, sidebar groups (local only), footer git status.
3. **Sessions:** ACP driver, tabs, transcript, composer, needs-input, state propagation to row/tile/tab.
4. **Tools:** Changes and Terminal.
5. **GitHub:** device flow, PR mirror, PR pill and link, PR-driven groups.

## Gotchas

- agent-thing installed curl hooks into `<worktree>/.claude/settings.local.json` that post to `goudad`. Gouda doesn't use hooks, but those entries are still in existing worktrees. Its latest commit stops them blocking when the daemon is missing; worth stripping them when adopting old worktrees later.
- `claude-agent-acp` drives the `claude` CLI and needs `CLAUDE_CODE_EXECUTABLE`; resolve it from the login shell's PATH, not the GUI app's.

## Open questions

- Bundle identifier (e.g. `nz.carlino.gouda`)?
- Default worktree location: sibling `<repo>.worktrees/` dir as above, or a central `~/gouda/worktrees/<project>/`?
