import { configure } from '@solidjs/testing-library'

// Renderer tests mount the whole shell, and CodeMirror loads grammars lazily. On a busy machine one
// step can take seconds, so waits get room to finish; a passing test never waits for these limits.
configure({ asyncUtilTimeout: 5_000 })

// jsdom lays nothing out, so nothing resizes; a test that cares stubs its own.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
