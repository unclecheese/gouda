# Gouda — Design Spec

macOS app for managing agentic coding sessions across projects and worktrees. Built on the Arctic Command system: terminal precision, one warm accent, dense but legible.

## Colors

### Surfaces
| Token | Hex | Use |
|---|---|---|
| `surface-lowest` | `#0c0e13` | Title bar, rails, tab strip, footer |
| `surface` | `#111318` | Main panel, active tab |
| `surface-low` | `#1a1b21` | Right rail, composer, cards, menus |
| `surface-container` | `#22252c` | Sidebar |
| `surface-high` | `#282c34` | Selected / hover rows, active segments |

### Strokes
| Token | Hex | Use |
|---|---|---|
| `stroke` | `#363b45` | Pills, buttons, active insets |
| `stroke-soft` | `#2a2e36` | Pane dividers, row separators |

### Text
| Token | Hex | Use |
|---|---|---|
| `ink-strong` | `#ffffff` | Selected / needs-input row names |
| `ink` | `#e6e8ec` | Primary text |
| `ink-2` | `#d5d9e0` | Unselected row names |
| `muted` | `#9aa3b0` | Secondary text, idle icons |
| `faint` | `#6b7482` | Labels, metadata, placeholders |

### Accent
| Token | Value | Use |
|---|---|---|
| `accent` | `#ff9357` | Primary actions, agent running, active tab/rail bar, links |
| `accent-hover` | `#ffa877` | Filled button hover |
| `accent-soft` | `rgba(255,147,87,.10)` | RUNNING tag bg |
| `selection` | `rgba(255,147,87,.32)` | Selected text, in the app and the code editor |
| `on-accent` | `#111318` | Text on accent fills |

### Status
| Token | Hex | Meaning |
|---|---|---|
| `good` | `#2ea043` | Dev server running, tool success, additions, clean git |
| `bad` | `#e5534b` | Deletions, errors, danger (Bypass permissions, a plan limit reached) |
| `warn` | `#d29922` | Agent needs input, uncommitted changes |
| `warn-ink` | `#e3b341` | NEEDS INPUT tag text (on `rgba(210,153,34,.16)`) |

### Agent states
| State | Row bar | Right indicator | Tag |
|---|---|---|---|
| Running | `accent` @35% with animated highlight sweeping vertically (2.2s) | Pulsing `accent` dot (1.6s) | `RUNNING` |
| Needs input | `warn` solid | Solid `warn` dot | `NEEDS INPUT` |
| Idle | `stroke` | Hollow 5px ring, `faint` | — |
| Merged (idle) | `good` @60% | Hollow ring | — |
| Archived | `stroke-soft` | Hollow ring | — |

### Alternate themes
Same token roles, swapped values: **Fjord** (slate, accent `#4fc3f7`), **Paper** (light, accent `#d9572b`), **Brine** (warm charcoal, accent `#f2c14e`, warn moved to `#e8833a`).

## Typography
- **Family:** JetBrains Mono (400/500/600/700) → `ui-monospace, SF Mono, Menlo, monospace`
- **Scale**
  - Worktree title (main header): 15px / 600 / −0.01em
  - Project title (sidebar): 14px / 600 / −0.01em
  - Transcript body: 14px / 400 / 1.55
  - Row names: 12.5px
  - UI controls: 11–11.5px
  - Labels: 10.5–11px, uppercase, 0.10–0.14em tracking, `faint`
  - Tags: 9.5px / 700 / 0.06em, uppercase

## Layout (1440 × 900 window)
```
┌ Title bar 40px ─────────────────────────────────────────────────────┐
├ Projects 64 ┬ Sections 64 ┬ Sidebar 290 ┬ Main (flex) ┬ Tools 55 ┤
├ Footer 26px ────────────────────────────────────────────────────────┤
```
- Window: 12px radius, 1px `stroke`, flat panes split by `stroke-soft` hairlines. No inset/rounded content panel.
- **Resizing:** every panel beside another drags wider or narrower; only the rails are fixed. Width figures here are defaults. The kit's `PanelResize` handle sits on the hairline between them: 6px of `col-resize` over the line, `stroke` on hover or focus, arrow keys step 16px, a double-click goes back to the default. A panel never goes under its minimum and always leaves the rest of its row 320px. Widths are remembered per panel, not per worktree.
- **Title bar:** traffic lights · sidebar toggle · centered breadcrumb `gouda / project / worktree` · `⌘K jump to…` pill · notifications bell with `accent` count badge.
- **Projects rail (outer):** 54×50 tiles, initials, 4px left color bar per project, `warn` dot when any worktree needs input, otherwise an `ink-strong` dot on another project with a turn you haven't seen. Active: `surface-low` + inset 1px `ink-2`. Another project with an agent running: a 2px `accent` @35% ring round the tile with a glow orbiting it (2.2s). Hovering or focusing a tile shows a tip to its right, pointing at it: `surface-low`, 1px `stroke`, 8px radius, the project name (13px, 600, `ink-strong`) and, for the first nine tiles, `⌘` and the tile's number as 22px keycaps (`surface-lowest`, 1px `stroke-soft`, 5px radius). ⌘1 to ⌘9 go to those projects, top to bottom; the Window menu lists them as Project 1 to 9.
- **Sections rail (inner):** GitHub, Issues, Docker, Workflows, Archive. 54px items, 18px icons, 2px stroke, optional 9px uppercase labels.
- **Collapsed mode:** the sidebar toggle hides the projects rail; the current project tile moves to the top of the sections rail. Hovering it opens a 230px menu listing projects (✓ for current, warn dot) and "Add project".
- **Sidebar:** header (project name + chevron, `~/code/<slug>` path, cog + pencil-square icon buttons) · My Work | Reviews segmented control, left out for a project that isn't on GitHub · the worktree list.
  - **My Work:** the project folder first and outside any group (a new project names it Main), then the user's own worktrees grouped In progress, Awaiting feedback, Merged.
  - **Reviews:** worktrees on someone else's pull request, grouped by where the user's review stands: Reviewing (not reviewed yet, or asked to again), In revision (changes requested or commented), Approved, then Merged, then Closed (closed unmerged). Each row names the author. The pencil opens Review a pull request: one search over others' open pull requests with no worktree, no tabs.
- **Main:** header (worktree name + chevron, branch pill, `#PR ↗` link; right: dev server pill, usage meter, filled `new` button) · session tab strip · transcript · composer.
- **Tools rail (right):** Sits under the worktree header, which stays put across every tool, and beside the tool and its terminal; section pages have none. Agent, Pull request, Changes, Context (notes on the left, what each source tells Claude on the right), Editor, Database, Dev server, Preview, API, Terminal. 48px cells with `stroke-soft` dividers, 16px icons; active = `surface-high` + 3px `accent` bar on the right edge.
- **Terminal panel:** the Terminal tool toggles a panel docked under whichever tool is on screen, its tool staying pressed alongside. 280px tall by default, dragged by a 6px `row-resize` top edge (`stroke` on hover or focus; arrow keys step 24px), never under 120px and always leaving the tool 160px; the height is remembered. A `stroke-soft` top border, the terminal tab strip with a `chevron-down` Hide at its end. Opening it on a worktree with no terminal starts one, a spinner standing in until it's up; closing the last one puts the panel away.
- **Changes:** an All | Unstaged segmented control heads the file list, on All by default. All lists everything the branch changes against the project's default branch, uncommitted and untracked files included, under `Against <base>` with the file count and `+added −removed` totals, read-only. Unstaged is the staged and unstaged list with its line controls. The commit box sits under either.
- **API:** the request list (resizable, 240px) has a Requests | Variables segmented control and `+`; under it Unsaved, This worktree, then the project's requests by folder, each row a 34px mono method tag (GET `good`, POST `accent`, PUT/PATCH `warn-ink`, DELETE `bad`), the name, and an `accent` dot for unsaved edits. Beside it the URL bar (method select, mono URL, filled `send`, which turns to Cancel while sending) over a meta line (folder/name, which renames or moves it, an Unsaved badge, Copy as curl, Save), then the request tabs and the response side by side, split by a resize handle. ⌘↵ sends, ⌘S saves, and a curl command pasted into the URL fills the whole request in.
- **Footer:** branch (accent icon) · git status dot + text · ahead/behind.

## Components
- **Pill:** 28px tall, 1px `stroke`, 10px radius, 11px text. Segmented actions separated by inner 1px borders.
- **Filled button:** `accent` bg, `on-accent` text, 8px radius, 700 weight, lowercase label.
- **Icon button:** 28×28, 6px radius, `muted` → `ink` on hover with `surface-high` bg.
- **Segmented control:** `surface-low` track, 1px `stroke-soft`; active segment `surface-high` + inset `stroke`.
- **Worktree row:** 4px status bar · name + (tag, `#PR · activity`) · status dot. Selected: `surface-high` + inset `stroke`. Unread (a turn of one of its sessions ended since you last looked, the session on screen aside): name `ink-strong` 600 and, while idle, a 6px `ink-strong` dot for the status dot. The My Work or Reviews segment not shown has the same dot after its label when one of its worktrees is unread.
- **Session tab:** editor-style, divided by `stroke-soft`; active tab = `surface` bg + 2px `accent` top inset; status dot before the name. A tab behind the active one with an unread turn has an `ink-strong` dot and name.
- **Usage meter:** one plan window at a time: its short label (`5h`, `week`), 10 segments 4×10px (`accent` filled / `stroke` empty), percent, `↻` reset time. Clicking shows the next window (5-hour, weekly, then any other the plan reports), remembered across restarts; the 5-hour one shows while the chosen one isn't reported. A 6px dot after the reset time flags a hidden window near (`warn`) or at (`bad`) its limit. The tooltip lists every window. Near the limit the filled segments turn `warn` and the figure `warn-ink`; at the limit both turn `bad`. When Claude gives a status but no percent, a status word (`ok`, `near limit`, `limit reached`) stands in for the segments and percent.
- **Transcript:** 56px timestamp gutter. Speaker labels uppercase (`YOU` muted, `CLAUDE` accent). User prompts in `surface-low` card with `›` accent glyph; the files sent with one sit under it, images as tool-image thumbnails and the rest as file chips. Tool calls as a list with a `stroke-soft` left rule: `● verb  path  meta`. Todos as `[x] [~] [ ]`.
- **Needs-input card:** `warn` 55% border, 7% fill, numbered answer rows with `→`, hover border `accent`.
- **Composer:** `surface-low`, 1px `stroke`, 10px radius; `›` prompt, `attach` pill, then on the right by `send ⏎` (filled `accent` when there's text or a file, `surface-high` when empty) the session's model, effort and permission mode as quiet `key value` toggles (24px, 6px radius, 11px, `faint` key, `muted` value, `surface-high` on hover). The model opens a menu above it; effort and mode step to the next choice on click, back on shift-click. A pick shows at once and goes to Claude once picking pauses (400ms) or on send, so stepping past Bypass never applies it. Bypass shows `bad` text, with a one-line `bad` warning above the input. A closed session says so in the bar. The composer takes focus when it appears. With no session open, the agent shows the composer alone over a `faint` "Claude starts when you send.", and the first message starts the session. `attach` picks files, which also come by paste or by drop anywhere on the session (a 1px dashed `accent` frame, "Drop to attach"); each waits above the input as a file chip (26px, 6px radius, `surface-lowest`, 1px `stroke-soft`, 11.5px `muted`): an 18px thumbnail for a pasted image, otherwise a file or image icon, then the name and an `x`.
- **Menus:** `surface-low`, 1px `stroke`, 10px radius, `0 12px 32px rgba(0,0,0,.5)`.

## Motion
- Hover: 150ms ease-out on color, background, border.
- Running: row bar highlight sweep 2.2s; project tile glow orbit 2.2s, and the same orbit round the My Work or Reviews segment not shown when one of its worktrees has an agent running; dot pulse ring 1.6s; "working" dot blink 1.2s.
- No other animation.

## Iconography
Lucide-style line icons, 2px stroke, round caps and joins. Sizes: 16px (title bar, tools rail), 18px (sections rail), 15px (sidebar actions), 12px (inline).
