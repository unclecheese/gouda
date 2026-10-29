# Gouda

A macOS app for managing agent sessions across projects and worktrees.

Design: `Gouda.html` and `DESIGN.md`. Phase 1 spec: `docs/spec/phase-1.md` and [#1](https://github.com/unclecheese/gouda/issues/1).

## Running

You'll need macOS, Node 22.18+ (24+ recommended), pnpm, Rust, and the `claude` CLI on your `PATH`. The shell runs the service with the first new-enough Node it finds on `PATH`, in nvm, or in Homebrew; set `GOUDA_NODE` to pick one.

```sh
pnpm install
pnpm dev          # Tauri shell + Vite renderer; the shell supervises the Node service
pnpm test         # vitest across every package
pnpm typecheck
GOUDA_BROWSER_SMOKE=1 pnpm vitest run plugins/browser/test/smoke.test.ts   # Claude's browser against the real Chrome
```

`GOUDA_DATA_DIR` overrides the data folder (`~/Library/Application Support/Gouda`).

## Using Gouda while working on it

`pnpm dev` runs Gouda from the repo you're editing, so a change there, a merge included, restarts its service and the Claude sessions running in it. To use Gouda day to day, build it from a checkout of its own instead:

```sh
pnpm app:update                       # clones this repo to ../gouda.build, builds main, installs ~/Applications/Gouda.app
pnpm app:update ~/src/gouda-app --ref release --install-dir /Applications
```

The installed app runs its service from that checkout, so it only changes when you run `app:update` again, then quit and reopen Gouda. It shares the data folder with `pnpm dev`, and only one of them can use it at a time: quit one before opening the other, or give `pnpm dev` its own with `GOUDA_DATA_DIR`.

## Opening pull requests from GitHub

The Chrome extension in `apps/extension`, which Brave runs too, puts **Review in Gouda** on GitHub's pull requests, which opens one's worktree, or checks it out for review when there's none. `app:update` builds it; see [its README](apps/extension/README.md) to load it.

## Letting Claude use a browser

Claude has a headless browser of Gouda's own, with no setup: its `browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_screenshot` and `browser_console` tools drive the Google Chrome or Chromium already installed, or the browser path in Settings. Nothing is downloaded. Each session gets a private context, local addresses open freely, and any other site asks first.

Gouda's Claude sessions also load your own MCP servers, from your user and project config, beside Gouda's. To use another browser server instead, add one once:

```sh
claude mcp add --scope user playwright -- npx @playwright/mcp@latest
# or
claude mcp add --scope user chrome-devtools -- npx chrome-devtools-mcp@latest
```

Claude gets the server's URL from its `dev_server` tool, or from a workflow's Dev server step.

## Layout

```
apps/desktop/      Tauri shell (src-tauri) and SolidJS renderer (src)
apps/service/      Node service entry: boots the server with its plugins, prints the handshake
apps/extension/    Chrome extension adding Gouda's links to GitHub
packages/protocol/ wire and domain types
packages/server/   Hono server, SQLite, events, core services
packages/core/     pure domain logic
packages/ui/       tokens and component kit
plugins/*          feature packages with server/client/contract halves
```
