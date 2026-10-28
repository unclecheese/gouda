import { For, type JSX } from 'solid-js'
import { Icon, type IconName } from '@gouda/ui/kit.tsx'
import { useApp } from '../state/app.tsx'
import type { SectionId } from '../state/ui.ts'

/** `label` fits under the rail's icon; `name` is the section's full name where there's room. */
export const SECTIONS: Array<{ id: SectionId; icon: IconName; label: string; name?: string }> = [
  { id: 'github', icon: 'github', label: 'GitHub' },
  { id: 'issues', icon: 'circle-dot', label: 'Issues' },
  { id: 'docker', icon: 'docker', label: 'Docker' },
  { id: 'workflows', icon: 'workflows', label: 'Flows', name: 'Workflows' },
  { id: 'archive', icon: 'archive', label: 'Archive' },
]

export function SectionsRail(props: { top?: JSX.Element }) {
  const app = useApp()
  return (
    <nav class="rail" style={{ 'z-index': 20 }} aria-label="Sections">
      {props.top}
      <For each={SECTIONS}>
        {(section) => (
          <button
            type="button"
            class="section-item"
            title={section.label}
            data-active={!app.ui.home && app.ui.section === section.id ? '' : undefined}
            onClick={() => app.setUi('section', (s) => (s === section.id && !app.ui.home ? null : section.id))}
          >
            <Icon name={section.icon} size={18} />
            <span class="label">{section.label}</span>
          </button>
        )}
      </For>
    </nav>
  )
}
