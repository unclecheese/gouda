import { createResource, createSignal, For, Show, type JSX } from 'solid-js'
import type { Project } from '@gouda/protocol/domain.ts'
import { PROJECT_PALETTE } from '@gouda/core/colour.ts'
import { DEFAULT_TEST_PATTERNS } from '@gouda/core/test-files.ts'
import { ApiError } from '@gouda/ui/errors.ts'
import { Button, Dialog, Field, SegmentedControl, TextInput } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import type { ProjectSettingsPageId } from '../state/ui.ts'
import { initials, ProjectBadge } from '../shell/ProjectBadge.tsx'
import { RemotesSection } from './RemotesSection.tsx'
import { SettingsRail, type SettingsGroup } from './SettingsRail.tsx'

type Mode = 'icon' | 'colour'

/** A page another part of Gouda draws. It registers its save, which resolves false to keep the dialog open, having shown why. */
type SectionView = (register: (save: () => Promise<boolean>) => void) => JSX.Element

type Sections = {
  /** The Database tool's page. */
  database?: SectionView
  /** The Dev server tool's page. */
  devServer?: SectionView
  /** Where the Preview tool opens. */
  preview?: SectionView
  /** Which teams and projects the Issues section shows. */
  sources?: SectionView
  /** The badges in each worktree's title bar. */
  badges?: SectionView
  /** How Claude's stack_measure measures a gh stack's branches. */
  stacks?: SectionView
}

const SECTION_PAGES: Partial<Record<ProjectSettingsPageId, keyof Sections>> = {
  issues: 'sources',
  'title-bar': 'badges',
  stacks: 'stacks',
  'dev-server': 'devServer',
  preview: 'preview',
  database: 'database',
}

const GROUPS: SettingsGroup<ProjectSettingsPageId>[] = [
  {
    label: 'Project',
    pages: [
      { id: 'general', title: 'General', icon: 'settings' },
      { id: 'worktrees', title: 'Worktrees', icon: 'git-branch' },
      { id: 'remotes', title: 'Remotes', icon: 'git-fork', lede: 'Changes to remotes apply straight away.' },
      { id: 'issues', title: 'Issues', icon: 'circle-dot', lede: 'The Issues section shows only what’s picked here.' },
      { id: 'diffs', title: 'Diffs', icon: 'changes', lede: 'How Changes and pull request diffs read.' },
      { id: 'stacks', title: 'Stacks', icon: 'gauge', lede: 'What Claude runs on each branch of a gh stack when asked to measure it.' },
    ],
  },
  {
    label: 'Each worktree',
    pages: [
      { id: 'title-bar', title: 'Title bar', icon: 'square-pen', lede: 'Badges beside the worktree’s name, from the repo’s badge file and yours. Each can link somewhere, show whether it’s up, and run commands.' },
      { id: 'dev-server', title: 'Dev server', icon: 'server' },
      { id: 'preview', title: 'Preview', icon: 'globe' },
      { id: 'database', title: 'Database', icon: 'database' },
    ],
  },
]

/**
 * A project's settings, a page at a time. A page is drawn when it's first opened and kept while the dialog is, so save
 * sends every page's edits. Saving stays on the first page that refuses its edits.
 */
export function ProjectSettingsDialog(props: Sections & { project: Project; page?: ProjectSettingsPageId | null; onClose(): void }) {
  const app = useApp()
  const groups = GROUPS.map((group) => ({ ...group, pages: group.pages.filter((page) => !SECTION_PAGES[page.id] || props[SECTION_PAGES[page.id]!]) }))
  const pages = groups.flatMap((group) => group.pages)
  const [current, setCurrent] = createSignal(pages.find((page) => page.id === props.page) ?? pages[0]!)
  const [opened, setOpened] = createSignal(new Set([current().id]))
  const open = (id: ProjectSettingsPageId) => {
    setCurrent(pages.find((page) => page.id === id)!)
    setOpened((seen) => new Set(seen).add(id))
  }

  const [name, setName] = createSignal(props.project.name)
  const [mode, setMode] = createSignal<Mode>(props.project.iconPath ? 'icon' : 'colour')
  const [iconPath, setIconPath] = createSignal(props.project.iconPath ?? '')
  const [colour, setColour] = createSignal(props.project.colour)
  const [label, setLabel] = createSignal(props.project.label ?? '')
  const [background, setBackground] = createSignal(props.project.iconBackground)
  const [postCreate, setPostCreate] = createSignal(props.project.postCreateCommand ?? '')
  const [tests, setTests] = createSignal((props.project.testPatterns ?? []).join('\n'))
  const [error, setError] = createSignal<string | null>(null)
  const [testsError, setTestsError] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const saves: { page: ProjectSettingsPageId; save: () => Promise<boolean> }[] = []
  const register = (page: ProjectSettingsPageId) => (save: () => Promise<boolean>) => saves.push({ page, save })
  const [suggestion] = createResource(() =>
    app.api.get<{ path: string | null }>(`/v1/projects/${props.project.id}/icon-suggestion`).then((r) => r.path, () => null),
  )

  const preview = (): Project => ({
    ...props.project,
    name: name(),
    colour: colour(),
    label: label().trim() || null,
    iconPath: mode() === 'icon' ? props.project.iconPath : null,
    iconBackground: background(),
  })

  const save = async (event?: Event) => {
    event?.preventDefault()
    if (busy()) return
    setBusy(true)
    try {
      await app.api.patch(`/v1/projects/${props.project.id}`, {
        name: name(),
        postCreateCommand: postCreate(),
        colour: colour(),
        label: label(),
        iconPath: mode() === 'icon' ? iconPath() : null,
        iconBackground: mode() === 'icon' ? background() : props.project.iconBackground,
        testPatterns: tests().split('\n'),
      })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      if (e instanceof ApiError && e.code === 'invalid_test_patterns') {
        setTestsError(message)
        open('diffs')
      } else {
        setError(message)
        open('general')
      }
      setBusy(false)
      return
    }
    const saved = await Promise.all(saves.map(async ({ page, save }) => ({ page, ok: await save() })))
    setBusy(false)
    const refused = pages.find((page) => saved.some((each) => each.page === page.id && !each.ok))
    if (refused) open(refused.id)
    else props.onClose()
  }

  /** A page's body, drawn once it's been opened and hidden while another is showing. */
  const page = (id: ProjectSettingsPageId, body: () => JSX.Element) => (
    <Show when={opened().has(id)}>
      <div class="settings-panel" hidden={current().id !== id}>{body()}</div>
    </Show>
  )
  const section = (id: ProjectSettingsPageId) => page(id, () => props[SECTION_PAGES[id]!]?.(register(id)))

  return (
    <Dialog
      title="Project settings"
      onClose={props.onClose}
      class="settings-dialog"
      footer={
        <>
          <Button onClick={props.onClose}>cancel</Button>
          <Button variant="filled" disabled={busy() || (mode() === 'icon' && !iconPath().trim())} onClick={() => void save()}>save</Button>
        </>
      }
    >
      <SettingsRail label="Project settings pages" groups={groups} current={current().id} onOpen={open} />
      <section class="settings-page" aria-label={current().title}>
        <h2 class="settings-page-title">{current().title}</h2>
        <Show when={current().lede}><p class="settings-page-lede">{current().lede}</p></Show>
        <form onSubmit={save} style={{ display: 'contents' }}>
          {page('general', () => (
            <>
              <Field label="Name">
                <TextInput value={name()} onInput={(e) => setName(e.currentTarget.value)} />
              </Field>
              <div class="project-look">
                <ProjectBadge project={preview()} size={44} />
                <SegmentedControl
                  options={[{ value: 'icon', label: 'icon' }, { value: 'colour', label: 'colour + label' }]}
                  value={mode()}
                  onChange={(next) => { setMode(next); setError(null) }}
                />
              </div>
              <Show
                when={mode() === 'icon'}
                fallback={
                  <>
                    <Field label="Colour">
                      <Swatches colour={colour()} onPick={setColour} />
                    </Field>
                    <Field label="Label" hint="Up to three characters. Blank uses the project's initials." error={error()}>
                      <TextInput maxLength={3} placeholder={initials(name())} value={label()} onInput={(e) => { setLabel(e.currentTarget.value); setError(null) }} />
                    </Field>
                  </>
                }
              >
                <Field label="Icon path" hint="An image in the repo, relative to its root: PNG, SVG, ICO, GIF, WebP or JPEG." error={error()}>
                  <TextInput placeholder="public/apple-touch-icon.png" value={iconPath()} onInput={(e) => { setIconPath(e.currentTarget.value); setError(null) }} />
                </Field>
                <Field label="Background" hint="For transparent icons that get lost on the dark rail.">
                  <Swatches
                    colour={background() ? colour() : null}
                    onPick={(c) => {
                      setBackground(c != null)
                      if (c) setColour(c)
                    }}
                    allowNone
                  />
                </Field>
                <Show when={suggestion() && suggestion() !== iconPath()}>
                  <span class="g-field-hint">
                    Found <code>{suggestion()}</code>.{' '}
                    <button type="button" class="link-button" onClick={() => setIconPath(suggestion()!)}>use it</button>
                  </span>
                </Show>
              </Show>
            </>
          ))}
          {page('worktrees', () => (
            <Field label="Post-create command" hint="Runs in each new worktree after it's created.">
              <TextInput placeholder="pnpm install" value={postCreate()} onInput={(e) => setPostCreate(e.currentTarget.value)} />
            </Field>
          ))}
          {section('issues')}
          {page('diffs', () => (
            <Field
              label="Test files"
              hint={<>One per line: a glob such as <code>*.test.*</code>, a folder such as <code>e2e/</code>, or a <code>/regular expression/</code> for the path. Empty uses the defaults shown. Turning off <b>Show tests</b> on a diff hides what these match.</>}
              error={testsError()}
            >
              <textarea
                class="g-input settings-context settings-tests"
                spellcheck={false}
                placeholder={DEFAULT_TEST_PATTERNS.join('\n')}
                value={tests()}
                onInput={(e) => {
                  setTests(e.currentTarget.value)
                  setTestsError(null)
                }}
              />
            </Field>
          ))}
          {section('stacks')}
          {section('title-bar')}
          {section('dev-server')}
          {section('preview')}
          {section('database')}
          <button type="submit" hidden />
        </form>
        {page('remotes', () => <RemotesSection project={props.project} />)}
      </section>
    </Dialog>
  )
}

function Swatches(props: { colour: string | null; onPick(colour: string | null): void; allowNone?: boolean }) {
  return (
    <div class="swatches">
      <Show when={props.allowNone}>
        <button type="button" class="swatch none" title="None" aria-label="No background" data-active={props.colour == null ? '' : undefined} onClick={() => props.onPick(null)} />
      </Show>
      <For each={PROJECT_PALETTE}>
        {(c) => (
          <button
            type="button"
            class="swatch"
            title={c}
            aria-label={`Colour ${c}`}
            data-active={props.colour?.toLowerCase() === c ? '' : undefined}
            style={{ background: c }}
            onClick={() => props.onPick(c)}
          />
        )}
      </For>
    </div>
  )
}
