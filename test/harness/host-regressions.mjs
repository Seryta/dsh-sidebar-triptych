// Host protocol and durability regressions. The production module is exercised
// through HTTP in independent Node processes; no production functions are mocked.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { TEST_COOKIE } from './server.mjs'

const API = '/plugins/dsh-sidebar-triptych/state'
const EVENTS = '/plugins/dsh-sidebar-triptych/events'
const WORKER = fileURLToPath(new URL('./host-worker.mjs', import.meta.url))
const headers = { cookie: `${TEST_COOKIE}=1`, 'content-type': 'application/json' }
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms))

async function request(host, body) {
  const response = await fetch(host.origin + API, {
    method: body === undefined ? 'GET' : 'POST', headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(8000),
  })
  return { status: response.status, body: await response.json() }
}

async function launch(home, ...args) {
  const child = fork(WORKER, [home, ...args], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  const ready = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Host worker startup timed out')) }, 8000)
    child.once('error', error => { clearTimeout(timeout); reject(error) })
    child.once('exit', code => { clearTimeout(timeout); reject(new Error(`Host worker exited during startup: ${code}`)) })
    child.on('message', message => {
      if (message.type === 'ready') { clearTimeout(timeout); resolve(message) }
      if (message.type === 'error') { clearTimeout(timeout); reject(new Error(message.message)) }
    })
  })
  return {
    ...ready, child, exited,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return exited
      child.send({ type: 'stop' })
      const done = await Promise.race([exited.then(() => true), delay(1500).then(() => false)])
      if (!done) child.kill('SIGKILL')
      return exited
    },
    async message(message, reply) {
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => { child.off('message', listener); reject(new Error(`worker reply timed out: ${reply}`)) }, 3000)
        const listener = value => {
          if (value.type !== reply) return
          clearTimeout(timeout)
          child.off('message', listener)
          resolve(value)
        }
        child.on('message', listener)
        child.send(message)
      })
    },
  }
}

async function openStates(host) {
  const controller = new AbortController()
  const response = await fetch(host.origin + EVENTS, { headers, signal: controller.signal })
  if (response.status !== 200) throw new Error(`SSE admission returned ${response.status}`)
  const states = []
  const reader = response.body.getReader()
  const pumping = (async () => {
    let buffer = ''
    const decoder = new TextDecoder()
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      buffer += decoder.decode(next.value, { stream: true })
      let at
      while ((at = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, at)
        buffer = buffer.slice(at + 2)
        if (!frame.includes('event: state')) continue
        const data = frame.split('\n').find(line => line.startsWith('data: '))
        if (data) states.push(JSON.parse(data.slice(6)))
      }
    }
  })().catch(error => { if (!controller.signal.aborted) throw error })
  return {
    states,
    async until(predicate, timeout = 1800) {
      const started = Date.now()
      while (Date.now() - started < timeout) {
        const found = states.find(predicate)
        if (found) return found
        await delay(20)
      }
      return null
    },
    async close() { controller.abort(); await pumping },
  }
}

function residue(home) {
  const directory = path.join(home, 'sidebar-triptych.json.tickets')
  const extra = fs.readdirSync(home).filter(name => name !== 'sidebar-triptych.json' && name !== 'sidebar-triptych.json.tickets')
  if (fs.existsSync(directory)) extra.push(...fs.readdirSync(directory).map(name => `tickets/${name}`))
  return extra.sort()
}

function seedPins(count) {
  return Array.from({ length: count }, (_, i) => ({ id: `ws_${i}`, before: i + 1 < count ? `ws_${i + 1}` : null }))
}

export async function hostRegressionChecks({ check, equal }) {
  const scenario = async (name, seed, run) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tp-host-regression-'))
    const file = path.join(home, 'sidebar-triptych.json')
    const workers = []
    if (seed) fs.writeFileSync(file, JSON.stringify(seed), { mode: 0o600 })
    const start = async (...args) => { const worker = await launch(home, ...args); workers.push(worker); return worker }
    try {
      await run({ home, file, start, workers })
    } catch (error) {
      check(`host regression: ${name} completes`, false, String(error?.stack || error))
    } finally {
      fs.chmodSync(home, 0o700)
      await Promise.all(workers.map(worker => worker.stop()))
      // The directory is exclusively created by this scenario, never DSH_HOME.
      const resolved = fs.realpathSync(home)
      if (resolved !== home || !path.basename(resolved).startsWith('dsh-tp-host-regression-')) throw new Error('unexpected cleanup directory')
      fs.rmSync(resolved, { recursive: true, force: true })
    }
  }

  await scenario('independent Hosts merge and follow', undefined, async ({ file, start }) => {
    const a = await start()
    const b = await start()
    check('host regression: Hosts run in independent processes', a.pid !== b.pid && a.pid !== process.pid, [a.pid, b.pid])
    const streamA = await openStates(a)
    const streamB = await openStates(b)
    try {
      const first = await request(a, { pin: { id: 'shared', before: 'after' } })
      const second = await request(b, { collapsed: { foot: false } })
      equal('host regression: B preserves the pin committed by A', second.body.pinned, [{ id: 'shared', before: 'after' }])
      equal('host regression: cross-process rev advances globally', second.body.rev, first.body.rev + 1)
      const observedA = await streamA.until(state => state.rev === second.body.rev && state.collapsed.foot === false)
      const observedB = await streamB.until(state => state.pinned?.some(entry => entry.id === 'shared'))
      check('host regression: SSE A sees B external commit', !!observedA, streamA.states)
      check('host regression: SSE B sees A external commit', !!observedB, streamB.states)
      const writes = await Promise.all(Array.from({ length: 20 }, (_, i) => request(i % 2 ? a : b, {
        pin: { id: `parallel_${i}`, before: null }, collapsed: { [i % 2 ? 'panels' : 'region']: false },
      })))
      check('host regression: all concurrent writes commit', writes.every(result => result.status === 200), writes.map(result => result.status))
      const revisions = writes.map(result => result.body.rev).sort((x, y) => x - y)
      equal('host regression: concurrent commits have unique gapless revisions', revisions, Array.from({ length: 20 }, (_, i) => second.body.rev + i + 1))
      const latestA = await request(a)
      const latestB = await request(b)
      equal('host regression: both GETs converge on same durable document', latestA.body, latestB.body)
      const actualIds = latestA.body.pinned.map(entry => entry.id).sort()
      equal('host regression: concurrent merge loses no pin', actualIds, ['shared', ...Array.from({ length: 20 }, (_, i) => `parallel_${i}`)].sort())
      const pushedA = await streamA.until(state => state.rev === latestA.body.rev)
      const pushedB = await streamB.until(state => state.rev === latestA.body.rev)
      check('host regression: both SSE streams converge to final global rev', !!pushedA && !!pushedB, { a: pushedA?.rev, b: pushedB?.rev, final: latestA.body.rev })
      equal('host regression: disk equals latest GET', JSON.parse(fs.readFileSync(file, 'utf8')), latestA.body)
      equal('host regression: atomic state file remains private', fs.statSync(file).mode & 0o777, 0o600)
    } finally { await streamA.close(); await streamB.close() }
  })

  await scenario('pin capacity and restart', { pinned: seedPins(200), rev: 9, updatedAt: '2026-01-01T00:00:00.000Z' }, async ({ start }) => {
    const a = await start()
    const before = await request(a)
    const rejected = await request(a, { pin: { id: 'overflow', before: null }, collapsed: { region: true } })
    equal('host regression: 201st new pin is rejected', rejected.status, 409)
    equal('host regression: rejected pin changes no field', (await request(a)).body, before.body)
    await a.stop()
    const restarted = await start()
    equal('host regression: all 200 pins survive restart', (await request(restarted)).body.pinned, seedPins(200))
    const repin = await request(restarted, { pin: { id: 'ws_0', before: 'new-anchor' } })
    check('host regression: existing pin can update at capacity', repin.status === 200 && repin.body.pinned.length === 200 && repin.body.pinned[0].before === 'new-anchor', repin)
  })

  await scenario('legacy over-limit data', { pinned: seedPins(203), restoring: Array.from({ length: 203 }, (_, i) => ({ id: `old_restore_${i}`, before: null, token: `old_token_${i}` })), rev: 12 }, async ({ start }) => {
    const a = await start()
    equal('host regression: legacy over-limit file is read without truncation', (await request(a)).body.pinned, seedPins(203))
    const changed = await request(a, { collapsed: { foot: false } })
    equal('host regression: unrelated write preserves every legacy pin', changed.body.pinned, seedPins(203))
    equal('host regression: legacy over-limit restore tasks are not truncated', changed.body.restoring?.length, 203)
    equal('host regression: legacy over-limit rejects only new pins', (await request(a, { pin: { id: 'new-extra' } })).status, 409)
    await a.stop()
    equal('host regression: legacy pins survive write then restart', (await request(await start())).body.pinned, seedPins(203))
  })

  await scenario('restore token protocol', { collapsed: { panels: true }, pinned: ['legacy'], rev: 3 }, async ({ start }) => {
    const a = await start()
    equal('host regression: legacy state defaults restoring to empty', (await request(a)).body.restoring, [])
    await request(a, { pin: { id: 'target', before: 'anchor' } })
    const unpinned = await request(a, { unpin: { id: 'target' } })
    const task = unpinned.body.restoring?.find(entry => entry.id === 'target')
    check('host regression: unpin durably records anchor and unique token', !!task && task.before === 'anchor' && typeof task.token === 'string' && task.token.length > 0, task)
    if (!task) return
    equal('host regression: repeated unpin creates no extra restore task', (await request(a, { unpin: { id: 'target' } })).body.restoring, [task])
    equal('host regression: stale token cannot ack restore', (await request(a, { restored: { id: task.id, token: task.token + '-wrong' } })).body.restoring, [task])
    equal('host regression: wrong id cannot ack restore', (await request(a, { restored: { id: 'other', token: task.token } })).body.restoring, [task])
    await a.stop()
    const b = await start()
    equal('host regression: restore task survives restart', (await request(b)).body.restoring, [task])
    equal('host regression: matching restore ack removes task', (await request(b, { restored: { id: task.id, token: task.token } })).body.restoring, [])
    const again = (await request(b, { pin: { id: 'target', before: 'anchor' } }), await request(b, { unpin: { id: 'target' } })).body.restoring[0]
    check('host regression: new unpin gets a different generation token', again.token !== task.token, { old: task.token, new: again.token })
    const repinned = await request(b, { pin: { id: 'target', before: null } })
    equal('host regression: repin cancels old restore task', repinned.body.restoring, [])
    const third = (await request(b, { unpin: { id: 'target' } })).body.restoring[0]
    equal('host regression: previous generation ack cannot remove newer task', (await request(b, { restored: { id: 'target', token: again.token } })).body.restoring, [third])
    equal('host regression: malformed restore ack is rejected', (await request(b, { restored: { id: 'target' } })).status, 400)
  })

  await scenario('restore capacity', {
    pinned: [{ id: 'still-pinned', before: 'original-anchor' }], rev: 5,
    restoring: Array.from({ length: 200 }, (_, i) => ({ id: `restore_${i}`, before: null, token: `token_${i}` })),
  }, async ({ start }) => {
    const a = await start()
    const before = (await request(a)).body
    const rejected = await request(a, { unpin: { id: 'still-pinned' }, collapsed: { foot: false } })
    equal('host regression: full restore queue rejects new task', rejected.status, 409)
    equal('host regression: full restore queue preserves pin and whole document', (await request(a)).body, before)
    await request(a, { restored: { id: 'restore_0', token: 'token_0' } })
    const accepted = await request(a, { unpin: { id: 'still-pinned' } })
    check('host regression: ack frees capacity without evicting another task', accepted.status === 200 && accepted.body.restoring?.length === 200 && accepted.body.restoring.some(entry => entry.id === 'still-pinned' && entry.before === 'original-anchor'), accepted)
  })

  await scenario('write failure and recovery', { pinned: [{ id: 'kept', before: null }], rev: 10 }, async ({ home, file, start }) => {
    const a = await start()
    const before = (await request(a)).body
    const stream = await openStates(a)
    await stream.until(() => true)
    const count = stream.states.length
    try {
      fs.chmodSync(home, 0o555)
      const failed = await request(a, { collapsed: { region: true }, pin: { id: 'not-durable' } })
      equal('host regression: failed disk write returns 503', failed.status, 503)
      equal('host regression: failed write does not change GET state', (await request(a)).body, before)
      equal('host regression: failed write does not change durable file', JSON.parse(fs.readFileSync(file, 'utf8')).pinned, before.pinned)
      await delay(650)
      equal('host regression: SSE never publishes uncommitted state', stream.states.slice(count).filter(state => state.pinned?.some(entry => entry.id === 'not-durable')), [])
    } finally { fs.chmodSync(home, 0o700); await stream.close() }
    const recovered = await request(a, { pin: { id: 'after-failure' } })
    check('host regression: write queue recovers after permission failure', recovered.status === 200 && recovered.body.pinned.some(entry => entry.id === 'after-failure'), recovered)
    equal('host regression: failure leaves no locks or temporary candidates', residue(home), [])
  })

  await scenario('live lock timeout and dead-owner recovery', undefined, async ({ home, file, start }) => {
    const a = await start()
    const before = (await request(a)).body
    const owner = await start('--ticket-owner')
    const started = Date.now()
    const blocked = await request(a, { pin: { id: 'blocked' } })
    const elapsed = Date.now() - started
    equal('host regression: live-owner lock yields bounded 503', blocked.status, 503)
    check('host regression: lock wait is bounded without evicting live owner', elapsed < 7000 && fs.existsSync(owner.ticket) && JSON.parse(fs.readFileSync(owner.ticket, 'utf8')).token === owner.token, { elapsed })
    equal('host regression: lock timeout leaves state unchanged', (await request(a)).body, before)
    owner.child.kill('SIGKILL')
    await owner.exited
    const recovered = await request(a, { pin: { id: 'after-crash' } })
    check('host regression: dead lock owner is recovered and mutation commits', recovered.status === 200 && recovered.body.pinned.some(entry => entry.id === 'after-crash'), recovered)
    equal('host regression: lock and candidates are removed after recovery', residue(home), [])
    const disposed = await a.message({ type: 'dispose' }, 'disposed')
    equal('host regression: dispose removes polling and heartbeat intervals', disposed.intervals, 0)
  })

  await scenario('two reapers and concurrent writes', { pinned: [{ id: 'baseline', before: null }], rev: 4 }, async ({ home, start }) => {
    const a = await start()
    const b = await start()
    const dead = await start('--ticket-owner', '--choosing')
    dead.child.kill('SIGKILL')
    await dead.exited
    const writes = await Promise.all(Array.from({ length: 20 }, (_, i) => request(i % 2 ? a : b, { pin: { id: `reaped_${i}` } })))
    check('host regression: both processes can race dead-ticket reclamation', writes.every(result => result.status === 200), writes.map(result => result.status))
    equal('host regression: recovery preserves global serialization for 20 writes', writes.map(result => result.body.rev).sort((x, y) => x - y), Array.from({ length: 20 }, (_, i) => i + 5))
    const latest = (await request(a)).body
    equal('host regression: no concurrent update is lost after dead-ticket recovery', latest.pinned.map(entry => entry.id).sort(), ['baseline', ...Array.from({ length: 20 }, (_, i) => `reaped_${i}`)].sort())
    equal('host regression: both recovery contenders read same final state', (await request(b)).body, latest)
    equal('host regression: dead and competing tickets leave no residue', residue(home), [])
  })

  await scenario('killed critical section never commits its candidate', { pinned: [], rev: 0 }, async ({ home, file, start }) => {
    const a = await start()
    const b = await start()
    const marker = path.join(home, 'paused-commit.json')
    await a.message({ type: 'pause-commit', marker }, 'pause-ready')
    const abandoned = request(a, { pin: { id: 'never-committed' } }).catch(error => ({ status: 'disconnected', error: String(error) }))
    const started = Date.now()
    while (!fs.existsSync(marker) && Date.now() - started < 3000) await delay(20)
    check('host regression: fault stops writer before atomic state rename', fs.existsSync(marker))
    if (!fs.existsSync(marker)) { a.child.kill('SIGKILL'); await a.exited; await abandoned; return }
    const candidate = JSON.parse(fs.readFileSync(marker, 'utf8')).source
    check('host regression: paused writer has complete uncommitted candidate', JSON.parse(fs.readFileSync(candidate, 'utf8')).pinned.some(entry => entry.id === 'never-committed'))
    const next = request(b, { pin: { id: 'committed-after-crash' } })
    await delay(50)
    a.child.kill('SIGKILL')
    await a.exited
    await abandoned
    const recovered = await next
    equal('host regression: successor commits after critical owner dies', recovered.status, 200)
    equal('host regression: abandoned candidate never contaminates successor state', recovered.body.pinned, [{ id: 'committed-after-crash', before: null }])
    equal('host regression: only committed write advances rev', recovered.body.rev, 1)
    equal('host regression: disk contains only successor commit', JSON.parse(fs.readFileSync(file, 'utf8')).pinned, recovered.body.pinned)
    fs.unlinkSync(marker)
    equal('host regression: dead writer candidate and ticket are reclaimed', residue(home), [])
  })

  await scenario('corrupt state is never replaced with defaults', { pinned: [{ id: 'kept', before: null }], rev: 10 }, async ({ file, start }) => {
    const a = await start()
    const before = fs.readFileSync(file, 'utf8')
    const stream = await openStates(a)
    await stream.until(() => true)
    try {
      fs.writeFileSync(file, '{incomplete-json')
      await delay(650)
      const changed = await request(a, { pin: { id: 'must-not-overwrite' } })
      equal('host regression: corrupt existing state makes POST fail closed', changed.status, 503)
      equal('host regression: failed update does not overwrite corrupt evidence', fs.readFileSync(file, 'utf8'), '{incomplete-json')
      equal('host regression: poll never broadcasts default empty state after parse failure', stream.states.filter(state => !state.pinned?.some(entry => entry.id === 'kept')), [])
    } finally { fs.writeFileSync(file, before); await stream.close() }
    check('host regression: repaired file permits later mutation', (await request(a, { pin: { id: 'after-repair' } })).status === 200)
  })

  await scenario('apply fixes state path', undefined, async ({ home, file, start }) => {
    const a = await start()
    const unrelated = path.join(home, 'other-home')
    fs.mkdirSync(unrelated)
    await a.message({ type: 'env', home: unrelated }, 'env-changed')
    const saved = await request(a, { pin: { id: 'fixed-home' } })
    check('host regression: later env changes cannot redirect an applied Host', saved.status === 200 && fs.existsSync(file) && !fs.existsSync(path.join(unrelated, 'sidebar-triptych.json')), { status: saved.status, original: fs.existsSync(file), redirected: fs.existsSync(path.join(unrelated, 'sidebar-triptych.json')) })
  })

  await scenario('session unread markers', undefined, async ({ file, start }) => {
    const a = await start()
    const stream = await openStates(a)
    await stream.until(state => Array.isArray(state.unread))
    try {
      equal('host regression: fresh state carries an empty unread list', (await request(a)).body.unread, [])
      const marked = await request(a, { unread: { id: 's-1' } })
      equal('host regression: unread marker is stored as a session id', marked.body.unread, ['s-1'])
      equal('host regression: repeated marker keeps one entry', (await request(a, { unread: { id: 's-1' } })).body.unread, ['s-1'])
      const second = await request(a, { unread: { id: 's-2' } })
      equal('host regression: markers accumulate in commit order', second.body.unread, ['s-1', 's-2'])
      const cleared = await request(a, { read: { id: 's-1' } })
      equal('host regression: read marker removes only that session', cleared.body.unread, ['s-2'])
      equal('host regression: reading an unmarked session is a no-op', (await request(a, { read: { id: 'never-marked' } })).body.unread, ['s-2'])
      check('host regression: SSE publishes the unread list', await stream.until(state => state.unread.length === 1 && state.unread[0] === 's-2'), stream.states)
      equal('host regression: malformed unread marker is rejected', (await request(a, { unread: { id: '  ' } })).status, 400)
      equal('host regression: string read marker is rejected', (await request(a, { read: 's-2' })).status, 400)
      equal('host regression: overlong unread id is rejected', (await request(a, { unread: { id: 'x'.repeat(201) } })).status, 400)
      const merged = await request(a, { collapsed: { region: true }, unread: { id: 's-3' } })
      equal('host regression: unread merges beside unrelated fields', [merged.body.collapsed.region, merged.body.unread], [true, ['s-2', 's-3']])
      await a.stop()
      const restarted = await start()
      equal('host regression: unread markers survive restart', (await request(restarted)).body.unread, ['s-2', 's-3'])
      equal('host regression: disk stores the unread list', JSON.parse(fs.readFileSync(file, 'utf8')).unread, ['s-2', 's-3'])
    } finally { await stream.close() }
  })

  await scenario('unread capacity', {
    unread: Array.from({ length: 200 }, (_, i) => `u_${i}`), collapsed: { panels: false }, rev: 7,
  }, async ({ start }) => {
    const a = await start()
    const before = (await request(a)).body
    const rejected = await request(a, { unread: { id: 'overflow' }, collapsed: { foot: false } })
    equal('host regression: 201st unread marker is rejected', rejected.status, 409)
    equal('host regression: rejected marker changes no field', (await request(a)).body, before)
    const existing = await request(a, { unread: { id: 'u_0' } })
    check('host regression: existing marker still commits at capacity', existing.status === 200 && existing.body.unread.length === 200, existing.status)
    const freed = await request(a, { read: { id: 'u_0' } })
    equal('host regression: clearing a marker frees capacity', freed.body.unread.length, 199)
    const accepted = await request(a, { unread: { id: 'overflow' } })
    check('host regression: marker accepted once capacity frees',
      accepted.status === 200 && accepted.body.unread.includes('overflow') && accepted.body.unread.length === 200, accepted.status)
  })

  await scenario('legacy document without unread', { collapsed: { panels: true }, pinned: [], rev: 4 }, async ({ start }) => {
    const a = await start()
    equal('host regression: legacy document defaults unread to empty', (await request(a)).body.unread, [])
    equal('host regression: new marker appends to a legacy document', (await request(a, { unread: { id: 'legacy-mark' } })).body.unread, ['legacy-mark'])
  })

  await scenario('legacy over-limit unread list', {
    unread: Array.from({ length: 203 }, (_, i) => `old_${i}`), rev: 2,
  }, async ({ start }) => {
    const a = await start()
    equal('host regression: legacy over-limit unread list is read whole', (await request(a)).body.unread.length, 203)
    const changed = await request(a, { collapsed: { foot: false } })
    equal('host regression: unrelated write preserves the over-limit list', changed.body.unread.length, 203)
    equal('host regression: over-limit list rejects new markers', (await request(a, { unread: { id: 'new-one' } })).status, 409)
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const results = []
  const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail })
  const equal = (name, actual, expected) => check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
  await hostRegressionChecks({ check, equal })
  const failed = results.filter(result => !result.ok).length
  console.log(JSON.stringify({ results, failed, passed: results.length - failed, total: results.length }, null, 2))
  process.exitCode = failed === 0 ? 0 : 1
}
