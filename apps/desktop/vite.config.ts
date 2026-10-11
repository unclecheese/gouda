import { defineConfig } from 'vitest/config'
import solid from 'vite-plugin-solid'
import tauri from './src-tauri/tauri.conf.json' with { type: 'json' }

const devPort = 5199

/** The built app's CSP, which Tauri serves, plus the dev server's own origin for Vite's client and HMR socket. */
function devCsp(): string {
  const csp: Record<string, string> = { ...tauri.app.security.csp }
  csp['connect-src'] += ` http://localhost:${devPort} ws://localhost:${devPort}`
  return Object.entries(csp).map(([directive, sources]) => `${directive} ${sources}`).join('; ')
}

export default defineConfig({
  plugins: [solid()],
  clearScreen: false,
  server: { port: devPort, strictPort: true, headers: { 'Content-Security-Policy': devCsp() } },
  build: { target: 'safari16', outDir: 'dist' },
  test: {
    name: 'desktop',
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'http://localhost/' } },
    setupFiles: ['test/setup.ts'],
    testTimeout: 20_000,
    server: { deps: { inline: [/solid-js/, /@solidjs/] } },
  },
  resolve: { conditions: ['development', 'browser'] },
})
