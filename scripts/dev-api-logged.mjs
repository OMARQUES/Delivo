import { chmodSync, copyFileSync, createWriteStream, existsSync, fchmodSync, mkdirSync, openSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import process from 'node:process'

const root = resolve(import.meta.dirname, '..')
const logDirectory = resolve(root, '.logs')
const smoke = process.argv.includes('--smoke')
const logPath = resolve(logDirectory, smoke ? 'api-dev-smoke.log' : 'api-dev.log')
const previousPath = resolve(logDirectory, 'api-dev.previous.log')

mkdirSync(logDirectory, { recursive: true })
if (!smoke && existsSync(logPath)) {
  copyFileSync(logPath, previousPath)
  chmodSync(previousPath, 0o600)
}

const logFd = openSync(logPath, 'w', 0o600)
fchmodSync(logFd, 0o600)
const output = createWriteStream(logPath, { fd: logFd, autoClose: true })
const command = smoke ? process.execPath : (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm')
const args = smoke
  ? ['-e', "console.log('api-log-smoke-out'); console.error('api-log-smoke-err')"]
  : ['--filter', '@delivery/api', 'dev']

if (!smoke) process.stdout.write(`API log: ${logPath}\n`)

const child = spawn(command, args, { cwd: root, env: process.env, stdio: ['inherit', 'pipe', 'pipe'] })
let finalized = false

function tee(stream, terminal) {
  stream.on('data', (chunk) => {
    terminal.write(chunk)
    output.write(chunk)
  })
}

tee(child.stdout, process.stdout)
tee(child.stderr, process.stderr)

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal)
  })
}

child.on('error', (error) => {
  if (finalized) return
  finalized = true
  const line = `Falha ao iniciar API: ${error.message}\n`
  process.stderr.write(line)
  output.end(line, () => { process.exitCode = 1 })
})

child.on('close', (code, signal) => {
  if (finalized) return
  finalized = true
  output.end(() => {
    process.exitCode = signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : (code ?? 1)
  })
})
