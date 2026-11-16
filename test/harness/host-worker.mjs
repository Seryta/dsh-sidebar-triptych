// A separate process per Host is essential: module reloads in one process cannot
// expose cross-process lost updates or dead lock ownership.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { startHarness } from './server.mjs'

const home = path.resolve(process.argv[2])
// Observe interval ownership without replacing the work each interval performs.
const intervals = new Set()
const nativeSetInterval = globalThis.setInterval
const nativeClearInterval = globalThis.clearInterval
globalThis.setInterval = (...args) => {
  const timer = nativeSetInterval(...args)
  intervals.add(timer)
  return timer
}
globalThis.clearInterval = timer => {
  intervals.delete(timer)
  return nativeClearInterval(timer)
}
let harness
let stopping = false
let ownedLock = null

async function stop() {
  if (stopping) return
  stopping = true
  try {
    if (harness) {
      await harness.dispose()
      await harness.close()
    }
    if (ownedLock) {
      try {
        const owner = JSON.parse(fs.readFileSync(ownedLock.file, 'utf8'))
        if (owner.pid === process.pid && owner.token === ownedLock.token) fs.unlinkSync(ownedLock.file)
      } catch { /* already released */ }
    }
  } finally {
    process.exit(0)
  }
}

process.on('message', async (message) => {
  if (message?.type === 'stop') return stop()
  if (message?.type === 'env') {
    process.env.DSH_HOME = message.home
    process.send?.({ type: 'env-changed' })
  }
  if (message?.type === 'pause-commit') {
    const rename = fs.renameSync
    const statePath = path.join(home, 'sidebar-triptych.json')
    fs.renameSync = (source, destination) => {
      if (path.resolve(destination) === statePath) {
        fs.writeFileSync(message.marker, JSON.stringify({ source, destination }))
        // Parent kills this process while its complete candidate remains uncommitted.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
      }
      return rename(source, destination)
    }
    process.send?.({ type: 'pause-ready' })
  }
  if (message?.type === 'dispose') {
    await harness?.dispose()
    process.send?.({ type: 'disposed', intervals: intervals.size })
  }
})
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

try {
  if (process.argv.includes('--ticket-owner')) {
    const directory = path.join(home, 'sidebar-triptych.json.tickets')
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const token = randomUUID()
    const file = path.join(directory, `${process.pid}.${token}.json`)
    const candidate = `${file}.candidate`
    const choosing = process.argv.includes('--choosing')
    try {
      fs.writeFileSync(candidate, JSON.stringify({ pid: process.pid, token, choosing, number: choosing ? 0 : 1 }), { mode: 0o600, flag: 'wx' })
      fs.renameSync(candidate, file)
    } finally {
      fs.rmSync(candidate, { force: true })
    }
    ownedLock = { file, token }
    process.send?.({ type: 'ready', pid: process.pid, ticket: file, token })
  } else {
    harness = await startHarness({ home })
    process.send?.({ type: 'ready', origin: harness.origin, home, pid: process.pid })
  }
} catch (error) {
  process.send?.({ type: 'error', message: String(error?.stack || error) })
  process.exit(1)
}
