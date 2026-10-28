import { defineConfig } from 'vitest/config'

/** One content script, as a classic script, since Chrome doesn't load content scripts as modules. */
export default defineConfig({
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome120',
    lib: { entry: 'src/content.ts', formats: ['iife'], name: 'gouda', fileName: () => 'content.js' },
  },
  test: {
    name: 'extension',
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'https://github.com/' } },
  },
})
