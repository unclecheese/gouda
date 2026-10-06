import { defineConfig } from 'vitest/config'
import solid from 'vite-plugin-solid'

export default defineConfig({
  plugins: [solid()],
  clearScreen: false,
  server: { port: 5199, strictPort: true },
  build: { target: 'safari16', outDir: 'dist' },
  test: {
    name: 'desktop',
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'http://localhost/' } },
    server: { deps: { inline: [/solid-js/, /@solidjs/] } },
  },
  resolve: { conditions: ['development', 'browser'] },
})
