// A stand-in dev server. It listens on PORT and answers 200, and its flags make it misbehave:
// --delay=ms before listening, --busy=n answers 503 n times first, --exit=code exits before listening,
// --crash-after=ms exits 4 once up, --port=n or --own-port listen elsewhere, --pidfile=path records its pid,
// --grandchild=path starts a child and records its pid, the child touching path.up once it runs, and --stubborn
// makes that child ignore SIGTERM and SIGHUP. --slow-stop=ms takes that long to exit on SIGTERM, touching
// --stopping=path first. --tls=dir serves https with dir's key.pem and cert.pem.
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createTlsServer } from 'node:https'

const flags = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [name, value] = arg.replace(/^--/, '').split('=')
  return [name, value ?? 'true']
}))

console.log(`booting with PORT=${process.env.PORT} GOUDA_DEV_PORT=${process.env.GOUDA_DEV_PORT} GITHUB_TOKEN=${process.env.GITHUB_TOKEN ?? ''}`)
if (flags.pidfile) writeFileSync(flags.pidfile, String(process.pid))
if (flags.grandchild) {
  const trap = flags.stubborn ? "process.on('SIGTERM', () => {}); process.on('SIGHUP', () => {});" : ''
  const child = spawn(process.execPath, ['-e', `${trap} require('node:fs').writeFileSync(${JSON.stringify(`${flags.grandchild}.up`)}, ''); setInterval(() => {}, 1000)`], { stdio: 'ignore' })
  writeFileSync(flags.grandchild, String(child.pid))
}
if (flags['slow-stop']) process.on('SIGTERM', () => {
  if (flags.stopping) writeFileSync(flags.stopping, '')
  setTimeout(() => process.exit(0), Number(flags['slow-stop']))
})
if (flags.exit) {
  console.error('could not start: config is broken')
  process.exit(Number(flags.exit))
}

let busy = Number(flags.busy ?? 0)
let hits = 0
const tls = flags.tls ? { key: readFileSync(`${flags.tls}/key.pem`), cert: readFileSync(`${flags.tls}/cert.pem`) } : null
const server = (tls ? (handler) => createTlsServer(tls, handler) : createServer)((req, res) => {
  hits++
  if (busy > 0) {
    busy--
    res.writeHead(503).end('warming up')
    return
  }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ path: req.url, hits }))
})

setTimeout(() => {
  const port = flags['own-port'] ? 0 : Number(flags.port ?? process.env.PORT)
  server.listen(port, '127.0.0.1', () => {
    const { port: bound } = server.address()
    console.log(`  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36m${tls ? 'https' : 'http'}://localhost:\x1b[1m${bound}\x1b[22m/\x1b[39m`)
    if (flags['crash-after']) setTimeout(() => {
      console.error('fatal: out of cheese')
      process.exit(4)
    }, Number(flags['crash-after']))
  })
}, Number(flags.delay ?? 0))
