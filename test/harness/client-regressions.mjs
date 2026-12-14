// Client regression scenarios run the real plugin against a controlled Workspace
// registry and a transport implementing the Host state protocol. Failures remain
// independent, so an old Client cannot hide later cases by failing the first one.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startHarness } from './server.mjs'
import { launchChromium } from './chromium.mjs'

async function setupClientScenario(seed = {}) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  await sleep(250)
  window.__dispose()
  await sleep(50)
  localStorage.clear()
  if (Array.isArray(seed.localUnread)) {
    localStorage.setItem('dsh-sidebar-triptych/unread', JSON.stringify(seed.localUnread))
  }
  // A 0.3 Host provides the native Session status service; `native: 'invalid'`
  // models a service object that cannot mark so the legacy path must stay.
  window.__nativeMarks = []
  window.__nativeStatus = seed.native === true
    ? {
        async mark(sessionId, unread) { window.__nativeMarks.push([sessionId, unread]) },
        readingReady: { getSnapshot: () => true, subscribe: () => () => {} },
      }
    : seed.native === 'invalid' ? {} : null
  const clone = (value) => JSON.parse(JSON.stringify(value))
  const state = {
    collapsed: { panels: true, region: false, foot: true }, pinned: [], restoring: [], unread: [], rev: 1,
    ...clone(seed.state || {}),
  }
  const sources = new Set()
  const transport = { requests: [], heldGets: [], heldPins: [], holdGet: !!seed.holdGet, holdPin: false, ignoreAbort: !!seed.ignoreAbort, aborted: 0 }
  let token = 0
  const publish = () => {
    state.rev += 1
    for (const source of [...sources]) source.send(state)
  }
  class Events {
    constructor() { this.listeners = new Map(); sources.add(this); queueMicrotask(() => this.send(state)) }
    addEventListener(name, listener) { this.listeners.set(name, listener) }
    send(value) { const listener = this.listeners.get('state'); if (listener) listener({ data: JSON.stringify(value) }) }
    close() { sources.delete(this) }
  }
  window.EventSource = seed.events === false ? undefined : Events
  const waitHeld = (entries, signal) => new Promise((resolve, reject) => {
    const abort = () => {
      transport.aborted += 1
      if (!transport.ignoreAbort) reject(new DOMException('aborted', 'AbortError'))
    }
    if (signal) {
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }
    entries.push(() => { if (signal) signal.removeEventListener('abort', abort); resolve() })
  })
  window.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null
    transport.requests.push({ method: init.method || 'GET', body, signal: init.signal })
    if (init.signal && init.signal.aborted) throw new DOMException('aborted', 'AbortError')
    if (!body) {
      const snapshot = clone(state)
      if (transport.holdGet) await waitHeld(transport.heldGets, init.signal)
      return new Response(JSON.stringify(snapshot), { status: 200 })
    }
    let status = 200
    if (body.pin) {
      const existing = state.pinned.some((entry) => entry.id === body.pin.id)
      if (!existing && state.pinned.length >= 200) status = 409
      else {
        state.pinned = [clone(body.pin), ...state.pinned.filter((entry) => entry.id !== body.pin.id)]
        state.restoring = state.restoring.filter((entry) => entry.id !== body.pin.id)
      }
    }
    if (body.unpin) {
      const entry = state.pinned.find((pin) => pin.id === body.unpin.id)
      if (entry && state.restoring.length >= 200) status = 409
      else if (entry) {
        state.pinned = state.pinned.filter((pin) => pin.id !== entry.id)
        state.restoring = [...state.restoring.filter((restore) => restore.id !== entry.id), { ...entry, token: 'restore-' + ++token }]
      }
    }
    if (body.restored) state.restoring = state.restoring.filter((entry) => entry.id !== body.restored.id || entry.token !== body.restored.token)
    if (body.unread && !state.unread.includes(body.unread.id)) {
      if (state.unread.length >= 200) status = 409
      else state.unread = [...state.unread, body.unread.id]
    }
    if (body.read) state.unread = state.unread.filter((id) => id !== body.read.id)
    if (body.collapsed) Object.assign(state.collapsed, body.collapsed)
    if (status === 200) publish()
    const snapshot = status === 200 ? clone(state) : { error: 'capacity reached' }
    if (body.pin && transport.holdPin) await waitHeld(transport.heldPins, init.signal)
    return new Response(JSON.stringify(snapshot), { status })
  }
  const ws = window.__workspaceTest
  ws.beforeInsert = null
  ws.afterInsert = null
  window.__inserts.length = 0
  const waitFor = async (predicate, timeout = 4500) => {
    const started = Date.now()
    while (Date.now() - started < timeout) { if (predicate()) return true; await sleep(25) }
    return false
  }
  const button = (id) => document.querySelector('.dsh-tp-pin[data-dsh-tp-pin-id="' + id + '"]')
  const sessionButton = (id) => document.querySelector('.dsh-tp-unread[data-dsh-tp-unread-id="' + id + '"]')
  const unreadRow = (id) => document.querySelector('[data-row-key="session:' + id + '"]')
  window.__clientScenario = {
    state, transport, ws, sleep, waitFor, button, sessionButton, unreadRow, clone, publish,
    boot() { return window.__boot() },
    async post(body) { return (await window.fetch('/plugins/dsh-sidebar-triptych/state', { method: 'POST', body: JSON.stringify(body) })).json() },
    rootAttrs() { return [...document.documentElement.attributes].map((entry) => entry.name).filter((name) => name.startsWith('data-dsh-tp')) },
  }
}

export async function clientRegressionChecks({ check, equal }) {
  async function scenario(name, seed, probe, assertions) {
    const host = await startHarness()
    let browser
    try {
      browser = await launchChromium()
      await browser.goto(host.origin + '/page.html')
      if (!await browser.waitFor('window.__mod')) throw new Error('fixture did not boot')
      await browser.evaluate('(' + setupClientScenario.toString() + ')(' + JSON.stringify(seed) + ')', true)
      const result = await browser.evaluate('(' + probe.toString() + ')(window.__clientScenario)', true)
      assertions(result)
    } catch (error) {
      check('client regression: ' + name + ' completes', false, String(error && error.stack || error))
    } finally {
      if (browser) {
        try { await browser.evaluate('window.__dispose && window.__dispose()') } catch { /* page already closed */ }
        const cleanup = await browser.close()
        check('client regression: ' + name + ' recycles browser', cleanup.leftover === 0, cleanup)
      }
      await host.close()
    }
  }

  await scenario('nested registry order', {}, async (s) => {
    s.ws.setParents({ ws_beta: 'ws_alpha' })
    s.boot()
    await s.waitFor(() => s.button('ws_beta'))
    s.button('ws_beta').click()
    await s.waitFor(() => s.ws.order()[0] === 'ws_beta')
    await s.sleep(2300)
    return { order: s.ws.order(), calls: window.__inserts, dom: [...document.querySelectorAll('#wsList [data-row-key^="workspace:"]')].map((row) => row.dataset.rowKey.slice(10)), subscriptions: s.ws.listenerCount() }
  }, (r) => {
    equal('client regression: tree pin updates global registry once', r.calls, [['ws_beta', 'ws_alpha']])
    equal('client regression: tree pin keeps parent-child presentation', r.dom, ['ws_alpha', 'ws_beta', 'ws_gamma'])
    equal('client regression: tree pin registry converges', r.order, ['ws_beta', 'ws_alpha', 'ws_gamma'])
    equal('client regression: client subscribes to workspace registry', r.subscriptions, 1)
  })

  await scenario('registry notification without DOM change', { state: { pinned: [{ id: 'ws_beta', before: 'ws_gamma' }] } }, async (s) => {
    s.ws.setOrder(['ws_beta', 'ws_alpha', 'ws_gamma'])
    s.boot()
    await s.sleep(200)
    s.ws.setOrder(['ws_alpha', 'ws_beta', 'ws_gamma'], false)
    const notified = await s.waitFor(() => s.ws.order()[0] === 'ws_beta', 1000)
    return { notified, calls: window.__inserts }
  }, (r) => check('client regression: registry subscription schedules correction before fallback timer', r.notified && r.calls.length > 0, r))

  await scenario('stale sort after unpin', { state: { pinned: [{ id: 'ws_gamma', before: 'ws_delta' }, { id: 'ws_beta', before: 'ws_delta' }] } }, async (s) => {
    const list = document.getElementById('wsList')
    const delta = list.firstElementChild.cloneNode(true)
    delta.dataset.ws = 'ws_delta'
    delta.querySelector('[data-row-key]').dataset.rowKey = 'workspace:ws_delta'
    list.appendChild(delta)
    s.ws.setOrder(['ws_alpha', 'ws_beta', 'ws_gamma', 'ws_delta'])
    let release
    const held = new Promise((resolve) => { release = resolve })
    s.ws.afterInsert = async (call) => { if (call.index === 0) await held }
    s.boot()
    await s.waitFor(() => window.__inserts.length > 0)
    await s.post({ unpin: { id: 'ws_beta' } })
    s.ws.setOrder(['ws_gamma', 'ws_alpha', 'ws_beta', 'ws_delta'])
    await s.sleep(75)
    release()
    await s.waitFor(() => s.state.restoring.length === 0)
    await s.sleep(2250)
    return { order: s.ws.order(), restoring: s.state.restoring, calls: window.__inserts }
  }, (r) => {
    equal('client regression: stale sort cannot undo completed unpin', r.order, ['ws_gamma', 'ws_alpha', 'ws_beta', 'ws_delta'])
    equal('client regression: unpin recovery is acknowledged after convergence', r.restoring, [])
    check('client regression: stale captured beta-before-gamma step is discarded', !r.calls.some(([id, before]) => id === 'ws_beta' && before === 'ws_gamma'), r.calls)
  })

  await scenario('retry restore after transient failure', { state: { pinned: [{ id: 'ws_beta', before: 'ws_gamma' }] } }, async (s) => {
    s.ws.setOrder(['ws_beta', 'ws_alpha', 'ws_gamma'])
    let offline = true
    s.ws.beforeInsert = () => { if (offline) throw new Error('temporary offline') }
    s.boot()
    await s.waitFor(() => s.button('ws_beta')?.dataset.pinned === '1')
    s.button('ws_beta').click()
    await s.waitFor(() => window.__inserts.length > 0)
    const pending = s.clone(s.state.restoring)
    const failedCalls = s.clone(window.__inserts)
    offline = false
    await s.waitFor(() => s.state.restoring.length === 0, 5000)
    return { pending, failedCalls, restoring: s.state.restoring, order: s.ws.order(), requests: s.transport.requests.map((request) => request.body) }
  }, (r) => {
    check('client regression: failed restore retains durable anchor and token', r.pending.length === 1 && r.pending[0].before === 'ws_gamma' && !!r.pending[0].token, r.pending)
    check('client regression: network error does not fall back to append', !r.failedCalls.some(([, before]) => before === null), r.failedCalls)
    equal('client regression: recovered network retries original anchor', r.order, ['ws_alpha', 'ws_beta', 'ws_gamma'])
    equal('client regression: successful restore clears pending task', r.restoring, [])
    check('client regression: restore acknowledgement names exact token', r.requests.some((body) => body?.restored?.token === r.pending[0]?.token), r.requests)
  })

  await scenario('refresh pending restore', { state: { pinned: [{ id: 'ws_beta', before: 'ws_gamma' }] } }, async (s) => {
    s.ws.setOrder(['ws_beta', 'ws_alpha', 'ws_gamma'])
    s.ws.beforeInsert = () => { throw new Error('offline until refresh') }
    s.boot()
    await s.waitFor(() => s.button('ws_beta')?.dataset.pinned === '1')
    s.button('ws_beta').click()
    await s.waitFor(() => window.__inserts.length > 0)
    window.__dispose()
    s.ws.beforeInsert = null
    s.boot()
    await s.waitFor(() => s.state.restoring.length === 0)
    return { order: s.ws.order(), restoring: s.state.restoring }
  }, (r) => {
    equal('client regression: fresh client resumes server restore task', r.order, ['ws_alpha', 'ws_beta', 'ws_gamma'])
    equal('client regression: refresh completes token acknowledgement', r.restoring, [])
  })

  await scenario('dispose late fetch', { events: false, holdGet: true, ignoreAbort: true }, async (s) => {
    s.boot()
    await s.waitFor(() => s.transport.heldGets.length > 0)
    window.__dispose()
    const before = s.rootAttrs()
    for (const release of s.transport.heldGets.splice(0)) release()
    await s.sleep(150)
    return { before, after: s.rootAttrs(), aborted: s.transport.aborted, listeners: s.ws.listenerCount(), signals: s.transport.requests.map((entry) => !!entry.signal) }
  }, (r) => {
    equal('client regression: late fetch cannot repaint disposed client', r.after, r.before)
    equal('client regression: disposed client leaves no root attributes', r.after, [])
    check('client regression: every client fetch has abort signal', r.signals.length > 0 && r.signals.every(Boolean), r.signals)
    check('client regression: dispose aborts in-flight fetch', r.aborted > 0, r.aborted)
    equal('client regression: dispose removes registry subscription', r.listeners, 0)
  })

  await scenario('dispose old sort chain', { state: { pinned: [{ id: 'ws_gamma', before: null }, { id: 'ws_beta', before: 'ws_gamma' }] } }, async (s) => {
    let release
    const held = new Promise((resolve) => { release = resolve })
    s.ws.afterInsert = async (call) => { if (call.index === 0) await held }
    s.boot()
    await s.waitFor(() => window.__inserts.length > 0)
    window.__dispose()
    const count = window.__inserts.length
    release()
    await s.sleep(175)
    return { count, after: window.__inserts.length, attrs: s.rootAttrs() }
  }, (r) => {
    equal('client regression: old sort does not send next request after dispose', r.after, r.count)
    equal('client regression: old sort completion leaves DOM clean', r.attrs, [])
  })

  await scenario('pin capacity rejection', { state: { pinned: Array.from({ length: 200 }, (_, i) => ({ id: 'limit_' + i, before: null })) } }, async (s) => {
    s.boot()
    await s.waitFor(() => s.button('ws_beta'))
    s.button('ws_beta').click()
    await s.sleep(250)
    return { pressed: s.button('ws_beta').getAttribute('aria-pressed'), local: JSON.parse(localStorage.getItem('dsh-sidebar-triptych/pinned')), calls: window.__inserts, gets: s.transport.requests.filter((entry) => entry.method === 'GET').length }
  }, (r) => {
    equal('client regression: rejected pin restores authoritative badge', r.pressed, 'false')
    check('client regression: rejected pin does not remain in local seed', !r.local.some((entry) => entry.id === 'ws_beta'), r.local.length)
    equal('client regression: rejected pin does not reorder registry', r.calls, [])
    check('client regression: 409 pulls authoritative state', r.gets >= 2, r.gets)
  })

  await scenario('pending registry retains restore', { state: { restoring: [{ id: 'ws_beta', before: 'ws_gamma', token: 'pending-restore' }] } }, async (s) => {
    s.ws.setOrder(['ws_beta', 'ws_alpha', 'ws_gamma'])
    s.ws.setPhase('pending')
    s.boot()
    await s.sleep(250)
    const pending = s.clone(s.state.restoring)
    const earlyAcks = s.transport.requests.filter((entry) => entry.body?.restored).length
    s.ws.setPhase('ready')
    await s.waitFor(() => s.state.restoring.length === 0)
    return { pending, earlyAcks, restoring: s.state.restoring, order: s.ws.order() }
  }, (r) => {
    equal('client regression: pending empty snapshot retains restore task', r.pending, [{ id: 'ws_beta', before: 'ws_gamma', token: 'pending-restore' }])
    equal('client regression: pending source absence cannot acknowledge deletion', r.earlyAcks, 0)
    equal('client regression: ready snapshot resumes retained restore', r.order, ['ws_alpha', 'ws_beta', 'ws_gamma'])
    equal('client regression: ready restore acknowledges after placement', r.restoring, [])
  })

  await scenario('legacy over-limit list remains readable', { state: { pinned: [...Array.from({ length: 200 }, (_, i) => ({ id: 'legacy_' + i, before: null })), { id: 'ws_alpha', before: 'ws_beta' }] } }, async (s) => {
    s.boot()
    await s.waitFor(() => s.button('ws_alpha'))
    await s.sleep(100)
    return { pressed: s.button('ws_alpha').getAttribute('aria-pressed'), localCount: JSON.parse(localStorage.getItem('dsh-sidebar-triptych/pinned')).length }
  }, (r) => {
    equal('client regression: historical 201st pin is not silently dropped', r.pressed, 'true')
    equal('client regression: local seed preserves all historical pins', r.localCount, 201)
  })

  await scenario('rapid pin-unpin posts remain ordered', {}, async (s) => {
    s.transport.holdPin = true
    s.boot()
    await s.waitFor(() => s.button('ws_beta'))
    s.button('ws_beta').click()
    s.button('ws_beta').click()
    await s.waitFor(() => s.transport.heldPins.length > 0)
    const outstanding = s.transport.requests.filter((entry) => entry.method === 'POST').map((entry) => entry.body)
    s.transport.holdPin = false
    for (const release of s.transport.heldPins.splice(0)) release()
    await s.waitFor(() => s.state.pinned.length === 0 && s.state.restoring.length === 0)
    return { outstanding, pinned: s.state.pinned, order: s.ws.order() }
  }, (r) => {
    equal('client regression: second mutation waits for first POST completion', r.outstanding.length, 1)
    check('client regression: first queued mutation is pin', !!r.outstanding[0]?.pin, r.outstanding)
    equal('client regression: last rapid click leaves workspace unpinned', r.pinned, [])
    equal('client regression: rapid cancel restores original order', r.order, ['ws_alpha', 'ws_beta', 'ws_gamma'])
  })

  await scenario('session unread marker round trip', {}, async (s) => {
    s.boot()
    await s.waitFor(() => s.sessionButton('s-a1'))
    const row = () => document.querySelector('[data-row-key="session:s-a1"]')
    const marker = () => {
      const style = getComputedStyle(row(), '::before')
      const slot = row().querySelector('[class*="_slot"]')
      const slotRect = slot.getBoundingClientRect()
      const rowRect = row().getBoundingClientRect()
      const center = rowRect.left + parseFloat(getComputedStyle(row()).borderLeftWidth)
        + parseFloat(style.left) + parseFloat(style.width) / 2
      return {
        content: style.content,
        width: style.width,
        round: style.borderRadius === '50%',
        inSlot: center >= slotRect.left - 1 && center <= slotRect.right + 1,
      }
    }
    const before = { attr: row().getAttribute('data-dsh-tp-unread'), content: marker().content }
    s.sessionButton('s-a1').click()
    const marked = await s.waitFor(() => s.state.unread.includes('s-a1'))
    const afterMark = {
      ...marker(),
      attr: row().getAttribute('data-dsh-tp-unread'),
      pressed: s.sessionButton('s-a1').getAttribute('aria-pressed'),
      label: s.sessionButton('s-a1').getAttribute('aria-label'),
      seeds: JSON.parse(localStorage.getItem('dsh-sidebar-triptych/unread') || '[]'),
    }
    row().click()
    const cleared = await s.waitFor(() => s.state.unread.length === 0)
    const afterOpen = {
      content: marker().content,
      attr: row().getAttribute('data-dsh-tp-unread'),
      pressed: s.sessionButton('s-a1').getAttribute('aria-pressed'),
      posts: s.transport.requests.filter((entry) => entry.method === 'POST').map((entry) => entry.body),
    }
    return { before, marked, afterMark, cleared, afterOpen }
  }, (r) => {
    equal('client regression: unread row starts unmarked', r.before, { attr: null, content: 'none' })
    check('client regression: marker click posts the session id', r.marked, r)
    equal('client regression: unread marker is a row-level dot, not a slot child',
      { content: r.afterMark.content, width: r.afterMark.width, round: r.afterMark.round, inSlot: r.afterMark.inSlot, attr: r.afterMark.attr },
      { content: '""', width: '6px', round: true, inSlot: true, attr: '1' })
    equal('client regression: unread button announces the marked state',
      { pressed: r.afterMark.pressed, label: r.afterMark.label }, { pressed: 'true', label: '取消未读标记' })
    equal('client regression: unread id is seeded locally for the first frame', r.afterMark.seeds, ['s-a1'])
    equal('client regression: opening the session clears dot and marker',
      { content: r.afterOpen.content, attr: r.afterOpen.attr, pressed: r.afterOpen.pressed }, { content: 'none', attr: null, pressed: 'false' })
    check('client regression: clearing posts a read operation',
      r.cleared && r.afterOpen.posts.some((body) => body?.read?.id === 's-a1'), r.afterOpen.posts)
  })

  await scenario('session row actions do not read', { state: { unread: ['s-b1'] } }, async (s) => {
    s.boot()
    await s.waitFor(() => s.sessionButton('s-b1'))
    const row = document.querySelector('[data-row-key="session:s-b1"]')
    const posts = () => s.transport.requests.filter((entry) => entry.method === 'POST').length
    const before = posts()
    row.querySelector('[class*="_rowActions"] button').click()
    await s.sleep(250)
    const afterMenu = { unread: s.clone(s.state.unread), posts: posts() - before }
    row.querySelector('.YDXeBa_title').click()
    const cleared = await s.waitFor(() => s.state.unread.length === 0)
    return { afterMenu, cleared }
  }, (r) => {
    equal('client regression: menu click inside the row keeps the unread marker',
      r.afterMenu, { unread: ['s-b1'], posts: 0 })
    check('client regression: title click reads the session', r.cleared, r)
  })

  await scenario('search tree session rows stay untouched', { state: { unread: ['s-search'] } }, async (s) => {
    s.boot()
    await s.waitFor(() => s.sessionButton('s-a1'))
    await s.sleep(150)
    const search = document.querySelector('#wsSearch [data-row-key="session:s-search"]')
    return {
      button: !!search.querySelector('.dsh-tp-unread'),
      marker: getComputedStyle(search, '::before').content,
      attr: search.getAttribute('data-dsh-tp-unread'),
      main: !!s.sessionButton('s-a1'),
    }
  }, (r) => {
    equal('client regression: search result rows get no unread affordance', r,
      { button: false, marker: 'none', attr: null, main: true })
  })

  await scenario('unread survives host rerender', { state: { unread: ['s-g1'] } }, async (s) => {
    s.boot()
    await s.waitFor(() => s.sessionButton('s-g1'))
    const row = () => document.querySelector('[data-row-key="session:s-g1"]')
    // 宿主重渲染把状态位与动作区的子节点全换掉
    row().querySelector('[class*="_slot"]').textContent = ''
    row().querySelector('[class*="_rowActions"]').textContent = ''
    const markerAfterWipe = getComputedStyle(row(), '::before').content
    await s.waitFor(() => row().querySelector('.dsh-tp-unread'), 3000)
    // 宿主自己的状态点占住那一格时，行尾标记仍然画在行上
    const hostDot = document.createElement('span')
    hostDot.className = 'YDXeBa_dot'
    row().querySelector('[class*="_slot"]').appendChild(hostDot)
    await s.sleep(120)
    const withHostDot = getComputedStyle(row(), '::before').content
    return {
      markerAfterWipe,
      button: !!row().querySelector('.dsh-tp-unread'),
      withHostDot,
    }
  }, (r) => {
    equal('client regression: host rerender cannot remove the row marker', r.markerAfterWipe, '""')
    check('client regression: host rerender restores the unread button', r.button, r)
    equal('client regression: host status dot does not hide the unread marker', r.withHostDot, '""')
  })

  await scenario('unread follows host row semantics', { state: { unread: ['s-arch', 's-blank', 's-a1'] } }, async (s) => {
    s.boot()
    await s.waitFor(() => s.sessionButton('s-a1'))
    await s.sleep(200)
    const arch = document.querySelector('[data-row-key="session:s-arch"]')
    const blank = document.querySelector('[data-row-key="session:s-blank"]')
    const normal = document.querySelector('[data-row-key="session:s-a1"]')
    return {
      archived: {
        attr: arch.getAttribute('data-dsh-tp-unread'),
        display: getComputedStyle(arch, '::before').display,
        button: !!arch.querySelector('.dsh-tp-unread'),
      },
      blank: {
        attr: blank.getAttribute('data-dsh-tp-unread'),
        content: getComputedStyle(blank, '::before').content,
        button: !!blank.querySelector('.dsh-tp-unread'),
      },
      normal: {
        attr: normal.getAttribute('data-dsh-tp-unread'),
        content: getComputedStyle(normal, '::before').content,
      },
    }
  }, (r) => {
    equal('client regression: archived rows keep the status cell blank',
      r.archived, { attr: '1', display: 'none', button: true })
    equal('client regression: draft rows get no unread affordance',
      r.blank, { attr: null, content: 'none', button: false })
    equal('client regression: normal rows show the marker',
      r.normal, { attr: '1', content: '""' })
  })

  await scenario('another device marks unread', {}, async (s) => {
    s.boot()
    await s.waitFor(() => s.sessionButton('s-a1'))
    s.state.unread = ['s-a1']
    s.publish()
    const row = document.querySelector('[data-row-key="session:s-a1"]')
    const appeared = await s.waitFor(() => row.getAttribute('data-dsh-tp-unread') === '1')
    return { appeared, pressed: s.sessionButton('s-a1').getAttribute('aria-pressed') }
  }, (r) => {
    check('client regression: SSE from another device paints the unread marker', r.appeared && r.pressed === 'true', r)
  })

  // 0.3 的 sessionStatus 已经负责未读的显示、跨设备同步和读取清除；插件不能
  // 再画第二个点、再写第二份未读列表，但三段折叠与收藏必须继续工作。
  await scenario('native session status owns unread', {
    native: true,
    state: { unread: ['s-a1', 's-b1'], pinned: [{ id: 'ws_beta', before: null }] },
    localUnread: ['s-old'],
  }, async (s) => {
    s.boot()
    await s.waitFor(() => s.button('ws_beta'))
    await s.sleep(350)
    const initial = {
      buttons: document.querySelectorAll('.dsh-tp-unread').length,
      dots: document.querySelectorAll('[data-dsh-tp-unread]').length,
      headers: document.querySelectorAll('.dsh-tp-h').length,
      local: localStorage.getItem('dsh-sidebar-triptych/unread'),
      marks: window.__nativeMarks.slice(),
      pins: document.querySelectorAll('.dsh-tp-pin').length,
    }
    s.button('ws_gamma').click()
    await s.waitFor(() => s.state.pinned.some((entry) => entry.id === 'ws_gamma'))
    document.querySelector('.dsh-tp-h[data-dsh-tp-key="foot"]').click()
    await s.waitFor(() => s.state.collapsed.foot === false)
    const posts = s.transport.requests.filter((entry) => entry.method === 'POST').map((entry) => entry.body)
    return {
      initial,
      pinMoved: s.state.pinned.some((entry) => entry.id === 'ws_gamma'),
      foot: s.state.collapsed.foot,
      unreadWrites: posts.filter((body) => body && (body.unread || body.read)),
      local: localStorage.getItem('dsh-sidebar-triptych/unread'),
      stateUnread: s.state.unread.slice(),
      marks: window.__nativeMarks.slice(),
    }
  }, (r) => {
    equal('client regression: native status suppresses the plugin unread UI', r.initial, {
      buttons: 0, dots: 0, headers: 3, local: '["s-old"]', marks: [], pins: 3,
    })
    check('client regression: native mode still folds the three segments', r.foot === false, r.foot)
    check('client regression: native mode still pins workspaces', r.pinMoved, r)
    equal('client regression: native mode sends no unread or read mutation', r.unreadWrites, [])
    equal('client regression: native mode leaves the legacy list untouched', r.stateUnread, ['s-a1', 's-b1'])
    equal('client regression: native mode keeps the legacy local copy for rollback', r.local, '["s-old"]')
    equal('client regression: native mode never calls mark itself', r.marks, [])
  })

  // 服务对象存在但没有 mark 时（旧/降级装配）必须继续走插件自己的未读路径。
  await scenario('native status without mark keeps legacy unread', {
    native: 'invalid',
    state: { unread: ['s-a1'] },
  }, async (s) => {
    s.boot()
    await s.waitFor(() => s.sessionButton('s-a1'))
    return {
      button: !!s.sessionButton('s-a1'),
      attr: s.unreadRow('s-a1').getAttribute('data-dsh-tp-unread'),
      local: localStorage.getItem('dsh-sidebar-triptych/unread'),
      marks: window.__nativeMarks.slice(),
    }
  }, (r) => {
    equal('client regression: unusable native status falls back to the legacy marker',
      r, { button: true, attr: '1', local: '["s-a1"]', marks: [] })
  })

  // P0.1 性能回归：SSE 在线时 60s 兜底轮询不再发 GET /state；SSE 断线后降级轮询恢复。
  await scenario('sse suppresses fallback polling until error', {}, async (s) => {
    const intervals = []
    const origSetInterval = window.setInterval
    const origClearInterval = window.clearInterval
    const sources = []
    const OrigES = window.EventSource
    window.setInterval = (fn, ms) => {
      const id = origSetInterval(() => {}, 60 * 60 * 1000)
      intervals.push({ id, fn, ms })
      return id
    }
    window.clearInterval = (id) => origClearInterval(id)
    window.EventSource = class TrackedES extends OrigES {
      constructor(...args) { super(...args); sources.push(this) }
    }
    try {
      s.boot()
      await s.waitFor(() => document.querySelectorAll('.dsh-tp-h').length === 3)
      await s.sleep(30)
      const before = s.transport.requests.filter((r) => r.method === 'GET').length
      const poll = intervals.find((entry) => entry.ms >= 30000)
      if (poll) poll.fn()
      await s.sleep(30)
      const whileOnline = s.transport.requests.filter((r) => r.method === 'GET').length
      // 触发断线（同时把 onerror 自身兜底计入）后，再触发降级轮询应拉取一次
      if (sources[0] && typeof sources[0].onerror === 'function') sources[0].onerror()
      await s.sleep(30)
      const afterError = s.transport.requests.filter((r) => r.method === 'GET').length
      if (poll) poll.fn()
      await s.sleep(30)
      const afterFallbackPoll = s.transport.requests.filter((r) => r.method === 'GET').length
      return {
        pollMs: poll ? poll.ms : 0,
        before,
        whileOnline,
        afterError,
        afterFallbackPoll,
      }
    } finally {
      window.setInterval = origSetInterval
      window.clearInterval = origClearInterval
      window.EventSource = OrigES
    }
  }, (r) => {
    check('client regression: fallback poll interval is >= 60s', r.pollMs >= 60000, r)
    check('client regression: no GET /state poll while SSE is online', r.whileOnline === r.before, r)
    check('client regression: fallback poll resumes after SSE error', r.afterFallbackPoll > r.afterError, r)
  })

  // 回归：页面冻结/挂起后恢复可见，即使 SSE 名义在线也必须补拉一次，避免侧栏长期陈旧。
  await scenario('visibility recovery pulls even while SSE is connected', {}, async (s) => {
    const sources = []
    const OrigES = window.EventSource
    window.EventSource = class TrackedES extends OrigES {
      constructor(...args) { super(...args); sources.push(this) }
    }
    let hidden = false
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    try {
      s.boot()
      await s.waitFor(() => document.querySelectorAll('.dsh-tp-h').length === 3)
      await s.sleep(50)
      const count = () => s.transport.requests.filter((r) => r.method === 'GET').length
      const online = count()
      hidden = true
      document.dispatchEvent(new Event('visibilitychange'))
      await s.sleep(30)
      const whileHidden = count()
      hidden = false
      document.dispatchEvent(new Event('visibilitychange'))
      await s.sleep(50)
      return {
        sseSources: sources.length,
        stateListener: !!(sources[0] && sources[0].listeners.get('state')),
        online, whileHidden, afterVisible: count(),
      }
    } finally {
      delete document.hidden
      window.EventSource = OrigES
    }
  }, (r) => {
    equal('client regression: visibility scenario keeps one live SSE source', [r.sseSources, r.stateListener], [1, true])
    check('client regression: hidden visibilitychange does not pull', r.whileHidden === r.online, r)
    check('client regression: visible visibilitychange pulls despite SSE online', r.afterVisible > r.whileHidden, r)
  })

  // 回归：SSE 重连成功（onopen）清空 onerror 的 10s 补拉节流，下一次断线立即补拉。
  await scenario('sse onopen resets the error pull throttle', {}, async (s) => {
    const sources = []
    const OrigES = window.EventSource
    window.EventSource = class TrackedES extends OrigES {
      constructor(...args) { super(...args); sources.push(this) }
    }
    try {
      s.boot()
      await s.waitFor(() => document.querySelectorAll('.dsh-tp-h').length === 3)
      await s.sleep(50)
      const count = () => s.transport.requests.filter((r) => r.method === 'GET').length
      const source = sources[0]
      if (!source || typeof source.onerror !== 'function' || typeof source.onopen !== 'function') {
        return { sourceReady: false }
      }
      const initial = count()
      source.onerror()
      await s.sleep(30)
      const afterFirstError = count()
      source.onerror()
      await s.sleep(30)
      const afterThrottledError = count()
      source.onopen()
      source.onerror()
      await s.sleep(30)
      return { sourceReady: true, initial, afterFirstError, afterThrottledError, afterReopenError: count() }
    } finally {
      window.EventSource = OrigES
    }
  }, (r) => {
    check('client regression: SSE source exposes open/error handlers', r.sourceReady === true, r)
    check('client regression: first SSE error pulls state', r.afterFirstError === r.initial + 1, r)
    check('client regression: repeated SSE error is throttled', r.afterThrottledError === r.afterFirstError, r)
    check('client regression: SSE reopen resets the error throttle', r.afterReopenError === r.afterThrottledError + 1, r)
  })

  // P0.1 性能回归：MutationObserver 收窄到侧栏祖先，主内容区流式 DOM 变动不触发全文档扫描。
  await scenario('mutation observer ignores non-sidebar streaming mutations', {}, async (s) => {
    s.boot()
    await s.waitFor(() => document.querySelectorAll('.dsh-tp-h').length === 3)
    await s.sleep(50)
    let docQueries = 0
    const origQsa = document.querySelectorAll.bind(document)
    document.querySelectorAll = (...args) => { docQueries += 1; return origQsa(...args) }
    const mainArea = document.createElement('div')
    mainArea.id = 'tp-non-sidebar-stream'
    document.body.appendChild(mainArea)
    try {
      for (let i = 0; i < 30; i += 1) {
        const chunk = document.createElement('span')
        chunk.textContent = 'tok-' + i
        mainArea.appendChild(chunk)
      }
      await s.sleep(80)
      return { docQueries }
    } finally {
      document.querySelectorAll = origQsa
      mainArea.remove()
    }
  }, (r) => {
    check('client regression: non-sidebar DOM mutations trigger zero document scans', r.docQueries === 0, r)
  })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const results = []
  const check = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); if (!ok) console.error('✗ ' + name + ' — ' + JSON.stringify(detail)) }
  const equal = (name, actual, expected) => check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
  await clientRegressionChecks({ check, equal })
  console.log(JSON.stringify({ passed: results.filter((entry) => entry.ok).length, total: results.length, results }, null, 2))
  process.exitCode = results.some((entry) => !entry.ok) ? 1 : 0
}
