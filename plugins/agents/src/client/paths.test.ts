import { expect, test } from 'vitest'
import { findFileRefs } from './paths.ts'

const found = (text: string) => findFileRefs(text).map(({ start, end, ...ref }) => ({ ...ref, text: text.slice(start, end) }))

test.each([
  ['/private/tmp/claude/scratchpad/query.sql', [{ path: '/private/tmp/claude/scratchpad/query.sql', text: '/private/tmp/claude/scratchpad/query.sql' }]],
  ['I drafted it in /tmp/x/plan.md, have a look.', [{ path: '/tmp/x/plan.md', text: '/tmp/x/plan.md' }]],
  ['See /Users/me/app/src/a.ts.', [{ path: '/Users/me/app/src/a.ts', text: '/Users/me/app/src/a.ts' }]],
  ['(/etc/hosts) and "/var/log/x.log"', [{ path: '/etc/hosts', text: '/etc/hosts' }, { path: '/var/log/x.log', text: '/var/log/x.log' }]],
  ['the Makefile at /code/app/Makefile: it runs', [{ path: 'Makefile', text: 'Makefile' }, { path: '/code/app/Makefile', text: '/code/app/Makefile' }]],
  ['~/notes/todo.md', [{ path: '~/notes/todo.md', text: '~/notes/todo.md' }]],
  ['/code/app/src/a.ts:42', [{ path: '/code/app/src/a.ts', line: 42, text: '/code/app/src/a.ts:42' }]],
  ['/code/app/src/a.ts:42-60', [{ path: '/code/app/src/a.ts', line: 42, endLine: 60, text: '/code/app/src/a.ts:42-60' }]],
  ['/code/café/naïve.md', [{ path: '/code/café/naïve.md', text: '/code/café/naïve.md' }]],
  ['src/server/plugin.ts', [{ path: 'src/server/plugin.ts', text: 'src/server/plugin.ts' }]],
  ['Open `src/a.ts:12-20` next.', [{ path: 'src/a.ts', line: 12, endLine: 20, text: 'src/a.ts:12-20' }]],
  ['./scripts/run.sh and package.json', [{ path: 'scripts/run.sh', text: './scripts/run.sh' }, { path: 'package.json', text: 'package.json' }]],
  ['the Makefile, then docker/Dockerfile', [{ path: 'Makefile', text: 'Makefile' }, { path: 'docker/Dockerfile', text: 'docker/Dockerfile' }]],
  ['config at .github/workflows/ci.yml.', [{ path: '.github/workflows/ci.yml', text: '.github/workflows/ci.yml' }]],
])('%s', (text, refs) => {
  expect(found(text)).toEqual(refs)
})

test.each([
  'https://example.com/a/b.ts',
  'and/or either/both',
  'a ratio of 1/2/3',
  '/tmp',
  'GET /v1/worktrees/:id/events',
  'src/relative/folder',
  'version 1.2.3',
  'the makefile',
])('%s has no file references', (text) => {
  expect(found(text)).toEqual([])
})
