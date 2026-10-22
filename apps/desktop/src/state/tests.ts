import { createMemo } from 'solid-js'
import { testMatcher, type TestFilter } from '@gouda/core/test-files.ts'
import type { Project } from '@gouda/protocol/domain.ts'
import type { App } from './app.tsx'

/** The project's test files, by its patterns, which one setting shows or hides in every diff. */
export function createTestFilter(app: App, project: () => Project | null | undefined): TestFilter {
  const isTest = createMemo(() => testMatcher(project()?.testPatterns))
  return { isTest: (path) => isTest()(path), shown: () => app.ui.showTests, show: (shown) => app.setUi('showTests', shown) }
}
