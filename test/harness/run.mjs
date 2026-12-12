// dsh-sidebar-triptych test harness — real host half + real client half.
//
//   node test/harness/run.mjs            # full run (needs chromium on PATH)
//   node test/harness/run.mjs --no-dom   # host-side assertions only
//
// Exit code 0 = every assertion passed.
import fs from 'node:fs'
import { startHarness, TEST_COOKIE } from './server.mjs'
import { launchChromium } from './chromium.mjs'
import { hostRegressionChecks } from './host-regressions.mjs'
import { clientRegressionChecks } from './client-regressions.mjs'

const DOM = !process.argv.includes('--no-dom')
const results = []
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail })
  if (!ok) console.error(`✗ ${name}${detail === undefined ? '' : ' — ' + JSON.stringify(detail)}`)
}

function equal(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  check(name, ok, ok ? actual : { actual, expected })
}

const API = '/plugins/dsh-sidebar-triptych/state'
const EVENTS = '/plugins/dsh-sidebar-triptych/events'

async function jsonFetch(url, init = {}) {
  const response = await fetch(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(8000),
  })
  const text = await response.text()
  let body
  try { body = text === '' ? undefined : JSON.parse(text) } catch { body = text }
  return { status: response.status, headers: response.headers, body }
}

async function hostChecks() {
  const harness = await startHarness()
  try {
    const base = harness.origin

    equal('host: routes registered (exact state+events)', harness.routes(), [
      `exact ${API}`,
      `exact ${EVENTS}`,
    ])

    const anonymous = await jsonFetch(base + API)
    check('host: unauthenticated GET is rejected', anonymous.status === 401, anonymous.status)

    const cookie = { cookie: `${TEST_COOKIE}=1` }
    const authed = await jsonFetch(base + API, { headers: cookie })
    check('host: authenticated GET returns state', authed.status === 200 && authed.body && authed.body.collapsed, authed)

    const head = await fetch(base + API, { method: 'HEAD', headers: cookie })
    check('host: HEAD answers 200 with content-length', head.status === 200 && head.headers.get('content-length') !== null, {
      status: head.status,
      contentLength: head.headers.get('content-length'),
    })

    const put = await jsonFetch(base + API, { method: 'PUT', headers: cookie })
    check('host: unsupported method answers 405', put.status === 405 && put.headers.get('allow') === 'GET, HEAD, POST', put.status)

    const crossOrigin = await jsonFetch(base + API, {
      method: 'POST',
      headers: { ...cookie, origin: 'http://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ collapsed: { panels: false } }),
    })
    check('host: cross-origin POST is rejected', crossOrigin.status === 403, crossOrigin.status)

    const badJson = await jsonFetch(base + API, {
      method: 'POST',
      headers: { ...cookie, 'content-type': 'application/json' },
      body: '{bad',
    })
    check('host: invalid JSON answers 400', badJson.status === 400, badJson.status)

    const oversized = await jsonFetch(base + API, {
      method: 'POST',
      headers: { ...cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ collapsed: { panels: true }, pad: 'x'.repeat(9000) }),
    }).catch((error) => ({ status: 'network-error', body: String(error) }))
    check('host: oversized body answers 413 (not a reset connection)', oversized.status === 413, oversized.status)

    // Baseline the full document, then PATCH-like partial writes.
    await jsonFetch(base + API, {
      method: 'POST',
      headers: { ...cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ collapsed: { panels: true, region: false, foot: true } }),
    })
    const partial = await jsonFetch(base + API, {
      method: 'POST',
      headers: { ...cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ collapsed: { foot: false } }),
    })
    equal('host: POST merges only the sent keys', partial.body.collapsed, { panels: true, region: false, foot: false })
    check('host: rev increases monotonically', partial.body.rev >= 2, partial.body.rev)

    // ---- workspace pins ----
    const pinOne = await jsonFetch(base + API, {
      method: 'POST',
      headers: { ...cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ pin: { id: 'ws_alpha', before: 'ws_beta' } }),
    })
    equal('host: pin stores the workspace and its restore anchor', pinOne.body.pinned, [{ id: 'ws_alpha', before: 'ws_beta' }])

    const pinTwo = await jsonFetch(base + API, {
      method: 'POST',
      headers: { ...cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ pin: { id: 'ws_gamma', before: null } }),
    })
    equal('host: the newest pin comes first', pinTwo.body.pinned, [
      { id: 'ws_gamma', before: null },
      { id: 'ws_alpha', before: 'ws_beta' },
    ])

    const rePin = await jsonFetch(base + API, {
      method: 'POST',
      headers: { ...cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ pin: { id: 'ws_alpha', before: 'ws_delta' } }),
    })
    equal('host: re-pinning moves it to the front and refreshes the anchor', rePin.body.pinned, [
      { id: 'ws_alpha', before: 'ws_delta' },
      { id: 'ws_gamma', before: null },
    ])

    const merged = await jsonFetch(base + API, {
      method: 'POST',
      headers: { ...cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ collapsed: { panels: false }, pin: { id: 'ws_beta', before: 'ws_alpha' } }),
    })
    equal('host: collapse and pin merge in one POST', {
      panels: merged.body.collapsed.panels,
      pinned: merged.body.pinned.map((entry) => entry.id),
    }, { panels: false, pinned: ['ws_beta', 'ws_alpha', 'ws_gamma'] })

    const unpin = await jsonFetch(base + API, {
      method: 'POST',
      headers: { ...cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ unpin: { id: 'ws_alpha' } }),
    })
    equal('host: unpin removes only that workspace', unpin.body.pinned.map((entry) => entry.id), ['ws_beta', 'ws_gamma'])

    const badPin = await jsonFetch(base + API, {
      method: 'POST',
      headers: { ...cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ pin: { before: 'ws_alpha' } }),
    })
    check('host: pin without an id answers 400', badPin.status === 400, badPin.status)

    const badUnpin = await jsonFetch(base + API, {
      method: 'POST',
      headers: { ...cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ unpin: { id: '   ' } }),
    })
    check('host: blank unpin id answers 400', badUnpin.status === 400, badUnpin.status)

    const onDisk = JSON.parse(fs.readFileSync(harness.statePath, 'utf8'))
    equal('host: pinned list is persisted', onDisk.pinned.map((entry) => entry.id), ['ws_beta', 'ws_gamma'])

    const mode = fs.statSync(harness.statePath).mode & 0o777
    check('host: state file is 0600', mode === 0o600, mode.toString(8))

    const leftovers = fs.readdirSync(harness.home).filter((name) => name.endsWith('.tmp'))
    equal('host: no temporary files left behind', leftovers, [])

    // SSE frame shape (first two frames).
    const controller = new AbortController()
    const stream = await fetch(base + EVENTS, { headers: cookie, signal: controller.signal })
    const reader = stream.body.getReader()
    const { value } = await reader.read()
    controller.abort()
    const text = new TextDecoder().decode(value)
    check('host: SSE sends retry + state frame', text.includes('retry:') && text.includes('event: state'), text.slice(0, 80))

    const anonymousEvents = await fetch(base + EVENTS, { signal: AbortSignal.timeout(4000) }).catch(() => null)
    check('host: unauthenticated SSE is rejected with an actual 401', anonymousEvents !== null && anonymousEvents.status === 401, anonymousEvents && anonymousEvents.status)

    const anonymousHead = await fetch(base + API, { method: 'HEAD' })
    check('host: unauthenticated HEAD is rejected', anonymousHead.status === 401, anonymousHead.status)

    // A rejected write cannot publish a state that did not commit to disk.
    const stateBefore = (await jsonFetch(base + API, { headers: cookie })).body
    fs.chmodSync(harness.home, 0o555)
    let failedWrite
    try {
      failedWrite = await jsonFetch(base + API, {
        method: 'POST',
        headers: { ...cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ collapsed: { region: true } }),
      })
    } finally {
      fs.chmodSync(harness.home, 0o755)
    }
    check('host: write failure answers 503 rather than false success', failedWrite.status === 503, failedWrite)
    const stateAfter = (await jsonFetch(base + API, { headers: cookie })).body
    equal('host: rejected write leaves revision and state unchanged', stateAfter, stateBefore)

    // A deployment without the connection service falls back to a strict Origin/Host check:
    // browsers pass it, header-less clients (curl) do not.
    const noConnection = await startHarness({ withConnection: false })
    try {
      const headerless = await jsonFetch(noConnection.origin + API)
      check('host: without connection service, header-less clients are refused', headerless.status === 403, headerless.status)

      const sameOrigin = await jsonFetch(noConnection.origin + API, {
        headers: { origin: noConnection.origin, host: new URL(noConnection.origin).host },
      })
      check('host: without connection service, same-origin requests still work', sameOrigin.status === 200, sameOrigin.status)

      const foreign = await jsonFetch(noConnection.origin + API, {
        headers: { origin: 'http://evil.example', host: new URL(noConnection.origin).host },
      })
      check('host: without connection service, foreign origins are refused', foreign.status === 403, foreign.status)
    } finally {
      await noConnection.close()
    }

    // ---- 0.3 named-route admission: the Host has authenticated the request and
    // passes the admitted Peer. The plugin must still require the local owner. ----
    const ownerPeer = await startHarness({ withConnection: false, peer: { principal: { kind: 'owner' } } })
    try {
      const read = await jsonFetch(ownerPeer.origin + API)
      check('host: an admitted owner Peer may read', read.status === 200, read.status)
      const write = await jsonFetch(ownerPeer.origin + API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ collapsed: { panels: false } }),
      })
      check('host: an admitted owner Peer may write',
        write.status === 200 && write.body.collapsed.panels === false, write.status)
      const controller = new AbortController()
      let events = null
      try {
        events = await fetch(ownerPeer.origin + EVENTS, { signal: controller.signal })
        check('host: an admitted owner Peer may open SSE', events.status === 200, events.status)
      } finally {
        controller.abort()
      }
    } finally {
      await ownerPeer.close()
    }

    for (const [label, peer] of [
      ['a non-owner Peer', { principal: { kind: 'viewer' } }],
      ['a Peer without a principal', {}],
    ]) {
      const denied = await startHarness({ withConnection: false, peer })
      try {
        const read = await jsonFetch(denied.origin + API)
        const write = await jsonFetch(denied.origin + API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ collapsed: { panels: false } }),
        })
        const controller = new AbortController()
        const events = await fetch(denied.origin + EVENTS, { signal: controller.signal })
        const sse = events.status
        controller.abort()
        check(`host: ${label} is rejected on read, write and SSE`,
          read.status === 403 && write.status === 403 && sse === 403,
          { read: read.status, write: write.status, sse })
      } finally {
        await denied.close()
      }
    }

    // 0.3 hosts that do not hand the handler a Peer still expose connection.admit().
    for (const [label, options, expected] of [
      ['an owner Peer', { connectionMode: 'admit-only', admitUnconditional: true, admitPrincipal: { kind: 'owner' } }, 200],
      ['a non-owner Peer', { connectionMode: 'admit-only', admitUnconditional: true, admitPrincipal: { kind: 'viewer' } }, 403],
      ['a rejection', { connectionMode: 'admit-only', admitRejection: 401 }, 401],
    ]) {
      const admitted = await startHarness(options)
      try {
        const read = await jsonFetch(admitted.origin + API)
        check(`host: 0.3 admit() with ${label} answers ${expected}`, read.status === expected, read.status)
      } finally {
        await admitted.close()
      }
    }

    // 0.2.2-rc.5 exposes both admission methods; the legacy one must keep deciding.
    const precedence = await startHarness({ requestRejectionStatus: 401, admitPrincipal: { kind: 'owner' } })
    try {
      const read = await jsonFetch(precedence.origin + API)
      check('host: legacy requestRejection still decides when admit() also exists', read.status === 401, read.status)
    } finally {
      await precedence.close()
    }

    // ---- 0.3 native sessionStatus owns unread, but the plugin must not touch
    // the user's legacy list: no automatic mark, no rewrite, no deletion. ----
    const nativeCalls = []
    const nativeStatus = { async mark(...args) { nativeCalls.push(args) } }
    const seeded = {
      unread: ['s-keep', 's-gone', 's-fail'],
      collapsed: { panels: false, region: false, foot: false },
      rev: 5,
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const nativeHost = await startHarness({
      seed: seeded,
      sessionStatus: nativeStatus,
    })
    try {
      const cookie = { cookie: `${TEST_COOKIE}=1` }
      const before = fs.readFileSync(nativeHost.statePath, 'utf8')
      const read = await jsonFetch(nativeHost.origin + API, { headers: cookie })
      equal('host: 0.3 reads the legacy list as it was', read.body.unread, seeded.unread)
      const controller = new AbortController()
      const events = await fetch(nativeHost.origin + EVENTS, { headers: cookie, signal: controller.signal })
      const sse = events.status
      controller.abort()
      await sleep(400)
      equal('host: 0.3 automatic state reads leave the file untouched', fs.readFileSync(nativeHost.statePath, 'utf8'), before)
      equal('host: 0.3 never marks the old list automatically', nativeCalls, [])
      const write = await jsonFetch(nativeHost.origin + API, {
        method: 'POST',
        headers: { ...cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ collapsed: { foot: true } }),
      })
      check('host: 0.3 still accepts unrelated preference writes', write.status === 200, write.status)
      equal('host: unrelated writes preserve the legacy unread list', write.body.unread, seeded.unread)
      equal('host: 0.3 keeps serving SSE', sse, 200)
    } finally {
      await nativeHost.close()
    }
  } finally {
    await harness.dispose()
    check('host: dispose removes every route', harness.routes().length === 0, harness.routes())
    await harness.close()
  }

  // Old state file (no pinned field) must keep working after the upgrade.
  const legacy = await startHarness({ seed: { collapsed: { foot: false }, rev: 7 } })
  try {
    const res = await jsonFetch(legacy.origin + API, { headers: { cookie: `${TEST_COOKIE}=1` } })
    equal('host: legacy state file without pinned reads as empty', res.body.pinned, [])
    check('host: legacy collapsed keys survive', res.body.collapsed.foot === false && res.body.collapsed.panels === true, res.body.collapsed)
  } finally {
    await legacy.close()
  }
}

const PAGE_PROBE = String.raw`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const disp = (el) => (el ? getComputedStyle(el).display : null)
  const q = (s) => document.querySelector(s)
  const hdr = (k) => q('.dsh-tp-h[data-dsh-tp-key="' + k + '"]')
  const attr = (n) => document.documentElement.getAttribute('data-dsh-tp-' + n)
  const pinBtn = (id) => q('.dsh-tp-pin[data-dsh-tp-pin-id="' + id + '"]')
  const order = () => [...document.querySelectorAll('#wsList > .bhn1Oq_groupSection')].map((el) => el.getAttribute('data-ws'))
  const pinSnapshot = () => ({
    order: order(),
    rows: [...document.querySelectorAll('#wsList [data-row-key^="workspace:"]')].map((row) => ({
      id: row.getAttribute('data-row-key').slice('workspace:'.length),
      pinned: row.getAttribute('data-dsh-tp-pinned'),
      mark: !!row.querySelector('.dsh-tp-pinmark'),
      button: !!row.querySelector('.dsh-tp-pin'),
      inActions: !!row.querySelector('[class*="_rowActions"] .dsh-tp-pin'),
      pressed: row.querySelector('.dsh-tp-pin') && row.querySelector('.dsh-tp-pin').getAttribute('aria-pressed'),
    })),
    inserts: window.__inserts.slice(),
    rowClicks: window.__rowClicks,
    allPins: document.querySelectorAll('.dsh-tp-pin').length,
    searchPin: !!q('#wsSearch .dsh-tp-pin'),
  })
  const out = { boot: null, steps: {} }
  await sleep(700)
  out.boot = {
    loads: window.__loads,
    exports: window.__mod ? Object.keys(window.__mod) : null,
    inject: window.__mod ? window.__mod.inject : null,
  }
  const snap = () => ({
    attrs: { panels: attr('panels'), region: attr('region'), foot: attr('foot'), narrow: attr('narrow'), inline: attr('inline') },
    displays: {
      panelList: disp(q('#panelList')),
      panelRow: disp(q('#panel-plugins')),
      regionArea: disp(q('#regionArea')),
      regionContent: disp(q('#wsRoot')),
      footerActions: disp(q('#footerActions')),
      settingsArea: disp(q('#settingsArea')),
    },
    headers: {
      panels: { exists: !!hdr('panels'), parent: hdr('panels') && hdr('panels').parentElement.id, first: q('#panelList') && q('#panelList').firstElementChild === hdr('panels'), display: disp(hdr('panels')), expanded: hdr('panels') && hdr('panels').getAttribute('aria-expanded') },
      region: { exists: !!hdr('region'), parent: hdr('region') && hdr('region').parentElement.id, first: q('#regionArea') && q('#regionArea').firstElementChild === hdr('region'), display: disp(hdr('region')), expanded: hdr('region') && hdr('region').getAttribute('aria-expanded') },
      foot: { exists: !!hdr('foot'), next: hdr('foot') && hdr('foot').nextElementSibling && hdr('foot').nextElementSibling.id, display: disp(hdr('foot')), expanded: hdr('foot') && hdr('foot').getAttribute('aria-expanded') },
    },
    inline: { count: document.querySelectorAll('.dsh-tp-inline').length, parent: q('.dsh-tp-inline') && q('.dsh-tp-inline').parentElement.id, display: disp(q('.dsh-tp-inline')), expanded: q('.dsh-tp-inline') && q('.dsh-tp-inline').getAttribute('aria-expanded') },
    parts: [...document.querySelectorAll('[data-dsh-tp-part]')].map((el) => (el.id || el.tagName) + '=' + el.getAttribute('data-dsh-tp-part')),
  })
  /**
   * 折叠条必须占满它那一行：宿主把 _panelList / _regionArea 钉在 grid 的固定行列里，
   * 折叠条一旦被当成滚动视口的兄弟节点，就会掉进最左 4px 装订线列（标签宽度归零）。
   */
  const geom = () => {
    const box = (el) => (el ? { left: Math.round(el.getBoundingClientRect().left), width: Math.round(el.getBoundingClientRect().width), height: Math.round(el.getBoundingClientRect().height) } : null)
    const label = (key) => {
      const el = hdr(key) && hdr(key).querySelector('.dsh-tp-t')
      return el ? { text: el.textContent, width: Math.round(el.getBoundingClientRect().width) } : null
    }
    const gap = (upper, lower) => (upper && lower ? Math.round(lower.getBoundingClientRect().top - upper.getBoundingClientRect().bottom) : null)
    return {
      panels: {
        bar: box(hdr('panels')), container: box(q('#panelList')), label: label('panels'),
        parent: hdr('panels') && hdr('panels').parentElement.id,
        gapToHeader: gap(hdr('panels'), q('#wsHeader')),
        gapToFirstRow: gap(hdr('panels'), q('.hHd-Xa_panelEntry')),
      },
      region: { bar: box(hdr('region')), container: box(q('#regionArea')), label: label('region'), parent: hdr('region') && hdr('region').parentElement.id },
    }
  }
  out.steps.initial = snap()
  out.steps.geomInitial = geom()
  out.steps.metrics = (() => {
    const pick = (el) => {
      if (!el) return null
      const s = getComputedStyle(el)
      // 只对比「行度量」（高、内边距、字体、颜色、圆角）；外边距是插件自己的节奏，单独断言。
      return {
        height: s.height, paddingLeft: s.paddingLeft, paddingRight: s.paddingRight,
        fontSize: s.fontSize, lineHeight: s.lineHeight, fontWeight: s.fontWeight,
        letterSpacing: s.letterSpacing, color: s.color, borderRadius: s.borderRadius,
      }
    }
    return { panelsBar: pick(hdr('panels')), footBar: pick(hdr('foot')), hostHeader: pick(q('#wsHeader')) }
  })()

  // ---- 工作区标题行整行可点（行内控件不抢） ----
  const regionState = () => ({ region: attr('region'), content: disp(q('#wsRoot')), bar: disp(hdr('region')) })
  const click = (el) => { if (el) el.dispatchEvent(new MouseEvent('click', { bubbles: true })) }
  click(q('#wsHeader'))
  await sleep(300)
  out.steps.headerRowClick = regionState()
  click(hdr('region'))
  await sleep(300)
  out.steps.headerRowClickRestore = regionState()
  click(q('#wsHeader .bhn1Oq_sectionLabel'))
  await sleep(300)
  out.steps.headerLabelClick = regionState()
  click(hdr('region'))
  await sleep(300)
  click(q('#wsHeader [aria-label="搜索"]'))
  await sleep(300)
  out.steps.headerControlClick = regionState()
  click(q('.dsh-tp-inline'))
  await sleep(300)
  out.steps.headerInlineClick = regionState()
  click(hdr('region'))
  await sleep(300)
  out.steps.headerRestore = regionState()

  // ---- 工作区置顶 ----
  out.steps.pinInitial = pinSnapshot()
  pinBtn('ws_beta') && pinBtn('ws_beta').click()
  await sleep(500)
  out.steps.pinOn = pinSnapshot()
  out.steps.pinState = (await (await fetch('/plugins/dsh-sidebar-triptych/state')).json()).pinned
  pinBtn('ws_beta') && pinBtn('ws_beta').click()
  await sleep(500)
  out.steps.pinOff = pinSnapshot()
  // 再置顶一次，供后面的「重渲染补回」断言用
  pinBtn('ws_beta') && pinBtn('ws_beta').click()
  await sleep(500)

  q('.dsh-tp-inline') && q('.dsh-tp-inline').click()
  await sleep(350)
  out.steps.afterInline = snap()
  out.steps.geomAfterInline = geom()

  hdr('panels') && hdr('panels').click()
  await sleep(350)
  out.steps.afterPanels = snap()
  out.steps.geomAfterPanels = geom()

  // 宿主重渲染：折叠条是宿主容器里的「外来节点」，容器整体重建时会一起没掉。
  // 面板列表整段清空、工作区根节点被换成新节点（React 重建时注入的箭头也不会保留）。
  const navEl = q('#panelList')
  const entries = [...navEl.querySelectorAll('.hHd-Xa_panelEntry')].map((el) => el.cloneNode(true))
  navEl.innerHTML = ''
  for (const el of entries) navEl.appendChild(el)
  const regionEl = q('#regionArea')
  const rootCopy = q('#wsRoot').cloneNode(true)
  // React 重建节点不会带着我们注入的控件（cloneNode 会连节点一起复制，但监听器回不来），
  // 所以这里把注入物一起摘掉，插件必须自己重新插一份带监听的。
  for (const el of rootCopy.querySelectorAll('.dsh-tp-inline, .dsh-tp-pin, .dsh-tp-pinmark')) el.remove()
  for (const el of rootCopy.querySelectorAll('[data-dsh-tp-pinned]')) el.removeAttribute('data-dsh-tp-pinned')
  q('#wsRoot').remove()
  regionEl.appendChild(rootCopy)
  await sleep(700)
  out.steps.afterHostRerender = {
    navFirst: navEl.firstElementChild && navEl.firstElementChild.className,
    navParts: navEl.querySelectorAll('[data-dsh-tp-part="panels"]').length,
    navRowsVisible: disp(navEl.querySelector('.hHd-Xa_panelEntry')),
    regionFirst: regionEl.firstElementChild && regionEl.firstElementChild.className,
    regionParts: regionEl.querySelectorAll('[data-dsh-tp-part="region"]').length,
    regionContentVisible: disp(regionEl.querySelector('#wsRoot')),
    inline: document.querySelectorAll('.dsh-tp-inline').length,
  }

  q('#shell').style.width = '56px'
  await sleep(900)
  out.steps.narrow = snap()

  const regionBefore = attr('region')
  q('.dsh-tp-inline') && q('.dsh-tp-inline').click()
  await sleep(350)
  out.steps.narrowClick = { regionBefore, regionAfter: attr('region') }

  q('#shell').style.width = '280px'
  await sleep(900)
  out.steps.wideAgain = snap()

  for (let i = 0; i < 5; i++) { const d = document.createElement('div'); d.textContent = 'x' + i; document.body.appendChild(d); await sleep(40) }
  await sleep(2400)
  out.steps.idempotent = {
    panels: document.querySelectorAll('.dsh-tp-h[data-dsh-tp-key="panels"]').length,
    region: document.querySelectorAll('.dsh-tp-h[data-dsh-tp-key="region"]').length,
    foot: document.querySelectorAll('.dsh-tp-h[data-dsh-tp-key="foot"]').length,
    inline: document.querySelectorAll('.dsh-tp-inline').length,
    pins: document.querySelectorAll('.dsh-tp-pin').length,
    marks: document.querySelectorAll('.dsh-tp-pinmark').length,
  }

  const header = q('#wsHeader')
  if (header) header.innerHTML = '<span class="bhn1Oq_sectionLabel">工作区</span>'
  // 宿主重渲染也会重建行内的 _rowActions：星标与置顶标记都要被补回
  const betaRow = q('[data-row-key="workspace:ws_beta"]')
  if (betaRow) {
    const actions = betaRow.querySelector('[class*="_rowActions"]')
    if (actions) actions.innerHTML = ''
    const mark = betaRow.querySelector('.dsh-tp-pinmark')
    if (mark) mark.remove()
  }
  await sleep(600)
  out.steps.afterRerender = {
    inline: document.querySelectorAll('.dsh-tp-inline').length,
    pin: pinBtn('ws_beta') ? pinBtn('ws_beta').getAttribute('aria-pressed') : null,
    mark: betaRow ? !!betaRow.querySelector('.dsh-tp-pinmark') : null,
    order: order(),
  }

  // 锚点本身也被置顶时，取消置顶应退回末尾，而不是插到置顶区最前
  pinBtn('ws_gamma') && pinBtn('ws_gamma').click()
  await sleep(450)
  pinBtn('ws_beta') && pinBtn('ws_beta').click()
  await sleep(450)
  out.steps.pinAnchorPinned = pinSnapshot()

  const styleBefore = !!q('style[data-plugin-css]')
  window.__dispose && window.__dispose()
  await sleep(250)
  out.steps.disposed = {
    headers: document.querySelectorAll('.dsh-tp-h').length,
    inline: document.querySelectorAll('.dsh-tp-inline').length,
    pins: document.querySelectorAll('.dsh-tp-pin, .dsh-tp-pinmark').length,
    pinnedAttr: document.querySelectorAll('[data-dsh-tp-pinned]').length,
    regionToggleAttr: document.querySelectorAll('[data-dsh-tp-region-toggle]').length,
    parts: document.querySelectorAll('[data-dsh-tp-part]').length,
    attrs: [...document.documentElement.attributes].map((a) => a.name).filter((n) => n.startsWith('data-dsh-tp')),
    styleBefore,
    styleAfter: !!q('style[data-plugin-css]'),
    flag: window.__DSH_SIDEBAR_TRIPTYCH__,
  }
  return JSON.stringify(out)
})()`

const NOHEADER_PROBE = String.raw`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const disp = (el) => (el ? getComputedStyle(el).display : null)
  const box = (el) => (el ? { left: Math.round(el.getBoundingClientRect().left), width: Math.round(el.getBoundingClientRect().width) } : null)
  const q = (s) => document.querySelector(s)
  const hdr = (k) => q('.dsh-tp-h[data-dsh-tp-key="' + k + '"]')
  const geom = () => {
    const bar = hdr('region')
    const label = bar && bar.querySelector('.dsh-tp-t')
    return {
      parent: bar && bar.parentElement.id,
      bar: box(bar),
      container: box(q('#regionArea')),
      label: label ? { text: label.textContent, width: Math.round(label.getBoundingClientRect().width) } : null,
    }
  }
  await sleep(700)
  const before = {
    inlineAttr: document.documentElement.getAttribute('data-dsh-tp-inline'),
    regionHeaderDisplay: disp(hdr('region')),
    regionDisplay: disp(q('#regionArea')),
    regionContentDisplay: disp(q('#wsRoot')),
    headerExists: !!hdr('region'),
    geom: geom(),
  }
  hdr('region') && hdr('region').click()
  await sleep(350)
  return JSON.stringify({
    before,
    after: {
      regionAttr: document.documentElement.getAttribute('data-dsh-tp-region'),
      regionDisplay: disp(q('#regionArea')),
      regionContentDisplay: disp(q('#wsRoot')),
      geom: geom(),
    },
  })
})()`

async function domChecks() {
  const harness = await startHarness()
  const browser = await launchChromium()
  try {
    await browser.goto(harness.origin + '/page.html')
    const booted = await browser.waitFor('window.__mod')
    check('dom: plugin booted', booted)
    const probe = JSON.parse(await browser.evaluate(PAGE_PROBE, true))
    const s = probe.steps

    check('dom: loader received {id, factory} with a require parameter', probe.boot.loads.length === 1 && probe.boot.loads[0].arity >= 1, probe.boot.loads)
    equal('dom: module exports apply+inject', probe.boot.exports, ['apply', 'inject'])

    equal('dom: default attrs (panels/foot collapsed, region open)', s.initial.attrs, { panels: '1', region: '0', foot: '1', narrow: '0', inline: '1' })
    equal('dom: default visibility', s.initial.displays, { panelList: 'flex', panelRow: 'none', regionArea: 'flex', regionContent: 'flex', footerActions: 'none', settingsArea: 'block' })
    check('dom: panels header is the first row inside #panelList', s.initial.headers.panels.parent === 'panelList' && s.initial.headers.panels.first === true, s.initial.headers.panels)
    check('dom: foot header sits before #footerActions', s.initial.headers.foot.next === 'footerActions', s.initial.headers.foot)
    check('dom: region inline chevron lives in the host header row', s.initial.inline.count === 1 && s.initial.inline.parent === 'wsHeader', s.initial.inline)
    equal('dom: only the foldable rows carry the part attribute', s.initial.parts, [
      'panel-plugins=panels', 'panel-schedules=panels', 'panel-context=panels', 'panel-more=panels',
      'wsRoot=region', 'footerActions=foot',
    ])
    // 0.2.2-rc.3 回归：滚动视口是 grid，折叠条若插成 _panelList 的兄弟节点会掉进 4px 装订线列。
    check('dom: collapsed panels bar still spans the whole row (not the 4px grid gutter)',
      s.geomInitial.panels.parent === 'panelList'
      && s.geomInitial.panels.bar !== null
      && s.geomInitial.panels.bar.width === s.geomInitial.panels.container.width
      && s.geomInitial.panels.bar.width > 200
      && s.geomInitial.panels.bar.left === s.geomInitial.panels.container.left,
      s.geomInitial.panels)
    check('dom: collapsed panels bar keeps its label readable',
      s.geomInitial.panels.label !== null && s.geomInitial.panels.label.text === '功能区' && s.geomInitial.panels.label.width > 40,
      s.geomInitial.panels.label)
    equal('dom: collapsed panels bar keeps the host section rhythm below it (8px margin + 2px grid spacer)', s.geomInitial.panels.gapToHeader, 10)

    // ---- 工作区标题行：整行可点，行内控件不抢 ----
    equal('dom: clicking the workspace header row collapses the region', s.headerRowClick, { region: '1', content: 'none', bar: 'flex' })
    equal('dom: the standalone bar re-expands the region', s.headerRowClickRestore, { region: '0', content: 'flex', bar: 'none' })
    equal('dom: clicking the header label collapses the region too', s.headerLabelClick, { region: '1', content: 'none', bar: 'flex' })
    equal('dom: header buttons keep their own action (no toggle)', s.headerControlClick, { region: '0', content: 'flex', bar: 'none' })
    equal('dom: the inline chevron toggles exactly once', s.headerInlineClick, { region: '1', content: 'none', bar: 'flex' })
    equal('dom: header click tests leave the region open', s.headerRestore, { region: '0', content: 'flex', bar: 'none' })
    const metrics = s.metrics
    equal('dom: panels bar matches the host section header row metrics', metrics.panelsBar, metrics.hostHeader)
    equal('dom: foot bar matches the host section header row metrics', metrics.footBar, metrics.hostHeader)
    check('dom: aria-expanded reflects state', s.initial.headers.panels.expanded === 'false' && s.initial.inline.expanded === 'true', {
      panels: s.initial.headers.panels.expanded,
      inline: s.initial.inline.expanded,
    })

    // ---- workspace pins ----
    equal('dom: every workspace row gets a pin button in the host row actions', s.pinInitial.rows.map((row) => row.button && row.inActions), [true, true, true])
    equal('dom: nothing is pinned at boot', s.pinInitial.rows.map((row) => row.pinned), [null, null, null])
    equal('dom: boot order is the host registry order', s.pinInitial.order, ['ws_alpha', 'ws_beta', 'ws_gamma'])
    equal('dom: the search tree gets no pin controls', { allPins: s.pinInitial.allPins, search: s.pinInitial.searchPin }, { allPins: 3, search: false })
    equal('dom: pinning moves the workspace to the top', s.pinOn.order, ['ws_beta', 'ws_alpha', 'ws_gamma'])
    equal('dom: pinning marks the row and shows the pin mark', {
      pinned: s.pinOn.rows.find((row) => row.id === 'ws_beta'),
      others: s.pinOn.rows.filter((row) => row.id !== 'ws_beta').map((row) => row.pinned),
    }, {
      pinned: { id: 'ws_beta', pinned: '1', mark: true, button: true, inActions: true, pressed: 'true' },
      others: [null, null],
    })
    equal('dom: pinning asks the host to place the row first', s.pinOn.inserts[0], ['ws_beta', 'ws_alpha'])
    check('dom: pinning does not toggle the workspace row', s.pinOn.rowClicks === 0, s.pinOn.rowClicks)
    equal('dom: pin state is persisted on the host', s.pinState.map((entry) => entry.id), ['ws_beta'])
    equal('dom: unpinning restores the saved neighbour', s.pinOff.order, ['ws_alpha', 'ws_beta', 'ws_gamma'])
    equal('dom: unpinning clears the mark and badge', s.pinOff.rows.map((row) => [row.id, row.pinned, row.mark]), [
      ['ws_alpha', null, false],
      ['ws_beta', null, false],
      ['ws_gamma', null, false],
    ])
    check('dom: unpinning restores before the saved anchor', s.pinOff.inserts.some((entry) => entry[0] === 'ws_beta' && entry[1] === 'ws_gamma'), s.pinOff.inserts)

    equal('dom: inline chevron collapses region', { region: s.afterInline.attrs.region, regionContent: s.afterInline.displays.regionContent, regionArea: s.afterInline.displays.regionArea, header: s.afterInline.headers.region.display }, { region: '1', regionContent: 'none', regionArea: 'flex', header: 'flex' })
    check('dom: collapsed region bar still spans the whole row',
      s.geomAfterInline.region.parent === 'regionArea'
      && s.geomAfterInline.region.bar !== null
      && s.geomAfterInline.region.bar.width === s.geomAfterInline.region.container.width
      && s.geomAfterInline.region.bar.width > 200,
      s.geomAfterInline.region)
    equal('dom: panels header expands panel list', { panels: s.afterPanels.attrs.panels, panelRow: s.afterPanels.displays.panelRow, first: s.afterPanels.headers.panels.first }, { panels: '0', panelRow: 'flex', first: true })
    check('dom: expanded panels bar keeps its full width above the rows',
      s.geomAfterPanels.panels.bar !== null
      && s.geomAfterPanels.panels.bar.width === s.geomAfterPanels.panels.container.width
      && s.geomAfterPanels.panels.label !== null && s.geomAfterPanels.panels.label.width > 40,
      s.geomAfterPanels.panels)
    equal('dom: host re-render keeps both bars first and re-marks the content', s.afterHostRerender, {
      navFirst: 'dsh-tp-h', navParts: 4, navRowsVisible: 'flex',
      regionFirst: 'dsh-tp-h', regionParts: 1, regionContentVisible: 'none', inline: 1,
    })

    equal('dom: narrow hides the three fold bars', { p: s.narrow.headers.panels.display, r: s.narrow.headers.region.display, f: s.narrow.headers.foot.display }, { p: 'none', r: 'none', f: 'none' })
    equal('dom: narrow hides the inline chevron too', s.narrow.inline.display, 'none')
    equal('dom: narrow forces every segment visible', { panelRow: s.narrow.displays.panelRow, regionContent: s.narrow.displays.regionContent, footerActions: s.narrow.displays.footerActions }, { panelRow: 'flex', regionContent: 'flex', footerActions: 'flex' })
    equal('dom: clicking the hidden chevron cannot change state', s.narrowClick.regionBefore, s.narrowClick.regionAfter)

    equal('dom: widening restores the pre-narrow fold state', { narrow: s.wideAgain.attrs.narrow, region: s.wideAgain.attrs.region }, { narrow: '0', region: s.afterPanels.attrs.region })

    equal('dom: fold bars and pins stay unique after churn', s.idempotent, { panels: 1, region: 1, foot: 1, inline: 1, pins: 3, marks: 1 })
    equal('dom: re-render wipes the chevron, observer restores it', s.afterRerender.inline, 1)
    equal('dom: re-render wipes the row actions, observer restores the pin', {
      pin: s.afterRerender.pin,
      mark: s.afterRerender.mark,
      order: s.afterRerender.order,
    }, { pin: 'true', mark: true, order: ['ws_beta', 'ws_alpha', 'ws_gamma'] })
    equal('dom: unpinning with a pinned anchor falls back to the end', {
      order: s.pinAnchorPinned.order,
      lastInsert: s.pinAnchorPinned.inserts[s.pinAnchorPinned.inserts.length - 1],
      beta: s.pinAnchorPinned.rows.find((row) => row.id === 'ws_beta'),
      gamma: s.pinAnchorPinned.rows.find((row) => row.id === 'ws_gamma'),
    }, {
      order: ['ws_gamma', 'ws_alpha', 'ws_beta'],
      lastInsert: ['ws_beta', null],
      beta: { id: 'ws_beta', pinned: null, mark: false, button: true, inActions: true, pressed: 'false' },
      gamma: { id: 'ws_gamma', pinned: '1', mark: true, button: true, inActions: true, pressed: 'true' },
    })

    equal('dom: dispose cleans every trace', { headers: s.disposed.headers, inline: s.disposed.inline, pins: s.disposed.pins, pinnedAttr: s.disposed.pinnedAttr, regionToggleAttr: s.disposed.regionToggleAttr, parts: s.disposed.parts, attrs: s.disposed.attrs, style: s.disposed.styleAfter, flag: s.disposed.flag }, { headers: 0, inline: 0, pins: 0, pinnedAttr: 0, regionToggleAttr: 0, parts: 0, attrs: [], style: false, flag: false })
  } finally {
    const cleanup = await browser.close()
    check('dom: chromium fully recycled', cleanup.leftover === 0, cleanup)
    await harness.close()
  }

  // Degraded variant (own harness so the state is pristine): no host _sectionHeader.
  const degradedHarness = await startHarness()
  const degradedBrowser = await launchChromium()
  try {
    await degradedBrowser.goto(degradedHarness.origin + '/page-noheader.html')
    check('dom: degraded page booted', await degradedBrowser.waitFor('window.__mod'))
    const degraded = JSON.parse(await degradedBrowser.evaluate(NOHEADER_PROBE, true))
    check('dom: without host section header the inline flag turns off', degraded.before.inlineAttr === '0', degraded.before)
    check('dom: without host section header the standalone bar stays reachable', degraded.before.regionHeaderDisplay === 'flex', degraded.before)
    check('dom: degraded region bar is a full-width row inside #regionArea',
      degraded.before.geom.parent === 'regionArea'
      && degraded.before.geom.bar !== null
      && degraded.before.geom.bar.width === degraded.before.geom.container.width
      && degraded.before.geom.bar.width > 200
      && degraded.before.geom.label !== null && degraded.before.geom.label.width > 40,
      degraded.before.geom)
    check('dom: standalone bar still collapses the region',
      degraded.after.regionAttr === '1' && degraded.after.regionContentDisplay === 'none',
      degraded.after)
    check('dom: collapsed standalone bar keeps its full width',
      degraded.after.geom.bar !== null
      && degraded.after.geom.bar.width === degraded.after.geom.container.width
      && degraded.after.geom.bar.width > 200,
      degraded.after.geom)
  } finally {
    const cleanup = await degradedBrowser.close()
    check('dom: degraded chromium fully recycled', cleanup.leftover === 0, cleanup)
    await degradedHarness.close()
  }
}

try {
  await hostChecks()
  await hostRegressionChecks({ check, equal })
  if (DOM) {
    await domChecks()
    await clientRegressionChecks({ check, equal })
  } else {
    console.log('· DOM assertions skipped (--no-dom)')
  }
} catch (error) {
  check('harness: completed without throwing', false, String(error && error.stack ? error.stack : error))
}

const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} assertions passed`)
if (process.env.TP_REPORT) {
  fs.writeFileSync(process.env.TP_REPORT, JSON.stringify({ results, failed: failed.length }, null, 2))
}
process.exitCode = failed.length === 0 ? 0 : 1
