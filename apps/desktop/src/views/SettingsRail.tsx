import { For } from 'solid-js'
import type { IconName } from '@gouda/ui/icons.tsx'
import { Icon, Label } from '@gouda/ui/kit.tsx'

export type SettingsPage<Id extends string> = { id: Id; title: string; icon: IconName; lede?: string }

export type SettingsGroup<Id extends string> = { label: string; pages: SettingsPage<Id>[] }

/** The list of a settings dialog's pages down its left side, under their groups. */
export function SettingsRail<Id extends string>(props: { label: string; groups: SettingsGroup<Id>[]; current: Id; onOpen(id: Id): void }) {
  return (
    <nav class="settings-rail" aria-label={props.label}>
      <For each={props.groups.filter((group) => group.pages.length)}>
        {(group) => (
          <div class="settings-group">
            <Label>{group.label}</Label>
            <For each={group.pages}>
              {(page) => (
                <button type="button" class="settings-nav" aria-current={props.current === page.id ? 'page' : undefined} onClick={() => props.onOpen(page.id)}>
                  <Icon name={page.icon} size={14} />
                  {page.title}
                </button>
              )}
            </For>
          </div>
        )}
      </For>
    </nav>
  )
}
