// dsh-sidebar-triptych test harness — real host half + real client half.
//
//   node test/harness/run.mjs            # full run (needs chromium on PATH)
//   node test/harness/run.mjs --no-dom   # host-side assertions only
//
// Exit code 0 = every assertion passed.
import fs from 'node:fs'
import { startHarness, TEST_COOKIE } from './server.mjs'
import { launchChromium } from './chromium.mjs'

const DOM = !process.argv.includes('--no-dom')
const results = []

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
  const response = await fetch(url, init)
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
    check('host: unauthenticated SSE is rejected', anonymousEvents === null || anonymousEvents.status === 401, anonymousEvents && anonymousEvents.status)

    const anonymousHead = await fetch(base + API, { method: 'HEAD' })
    check('host: unauthenticated HEAD is rejected', anonymousHead.status === 401, anonymousHead.status)

    // A failed disk write must not advance rev: after a restart the on-disk rev has to stay
    // >= whatever the clients already know, or they would drop every later server update.
    const revBefore = (await jsonFetch(base + API, { headers: cookie })).body.rev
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
    check('host: write failure keeps rev stable', failedWrite.status === 200 && failedWrite.body.rev === revBefore, {
      revBefore,
      status: failedWrite.status,
      revAfter: failedWrite.body && failedWrite.body.rev,
    })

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
      regionArea: disp(q('#regionArea')),
      footerActions: disp(q('#footerActions')),
      settingsArea: disp(q('#settingsArea')),
    },
    headers: {
      panels: { exists: !!hdr('panels'), next: hdr('panels') && hdr('panels').nextElementSibling && hdr('panels').nextElementSibling.id, display: disp(hdr('panels')), expanded: hdr('panels') && hdr('panels').getAttribute('aria-expanded') },
      region: { exists: !!hdr('region'), display: disp(hdr('region')), expanded: hdr('region') && hdr('region').getAttribute('aria-expanded') },
      foot: { exists: !!hdr('foot'), next: hdr('foot') && hdr('foot').nextElementSibling && hdr('foot').nextElementSibling.id, display: disp(hdr('foot')), expanded: hdr('foot') && hdr('foot').getAttribute('aria-expanded') },
    },
    inline: { count: document.querySelectorAll('.dsh-tp-inline').length, parent: q('.dsh-tp-inline') && q('.dsh-tp-inline').parentElement.id, display: disp(q('.dsh-tp-inline')), expanded: q('.dsh-tp-inline') && q('.dsh-tp-inline').getAttribute('aria-expanded') },
    parts: [...document.querySelectorAll('[data-dsh-tp-part]')].map((el) => (el.id || el.tagName) + '=' + el.getAttribute('data-dsh-tp-part')),
  })
  out.steps.initial = snap()
  out.steps.metrics = (() => {
    const pick = (el) => {
      if (!el) return null
      const s = getComputedStyle(el)
      return {
        height: s.height, paddingLeft: s.paddingLeft, paddingRight: s.paddingRight,
        marginTop: s.marginTop, marginBottom: s.marginBottom,
        fontSize: s.fontSize, lineHeight: s.lineHeight, fontWeight: s.fontWeight,
        letterSpacing: s.letterSpacing, color: s.color, borderRadius: s.borderRadius,
      }
    }
    return { panelsBar: pick(hdr('panels')), footBar: pick(hdr('foot')), hostHeader: pick(q('#wsHeader')) }
  })()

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

  hdr('panels') && hdr('panels').click()
  await sleep(350)
  out.steps.afterPanels = snap()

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
  const q = (s) => document.querySelector(s)
  const hdr = (k) => q('.dsh-tp-h[data-dsh-tp-key="' + k + '"]')
  await sleep(700)
  const before = {
    inlineAttr: document.documentElement.getAttribute('data-dsh-tp-inline'),
    regionHeaderDisplay: disp(hdr('region')),
    regionDisplay: disp(q('#regionArea')),
    headerExists: !!hdr('region'),
  }
  hdr('region') && hdr('region').click()
  await sleep(350)
  return JSON.stringify({
    before,
    after: {
      regionAttr: document.documentElement.getAttribute('data-dsh-tp-region'),
      regionDisplay: disp(q('#regionArea')),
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
    equal('dom: default visibility', s.initial.displays, { panelList: 'none', regionArea: 'flex', footerActions: 'none', settingsArea: 'block' })
    check('dom: panels header sits before #panelList', s.initial.headers.panels.next === 'panelList', s.initial.headers.panels)
    check('dom: foot header sits before #footerActions', s.initial.headers.foot.next === 'footerActions', s.initial.headers.foot)
    check('dom: region inline chevron lives in the host header row', s.initial.inline.count === 1 && s.initial.inline.parent === 'wsHeader', s.initial.inline)
    equal('dom: only sidebar segments are marked', s.initial.parts, ['panelList=panels', 'regionArea=region', 'footerActions=foot'])
    const metrics = s.metrics
    equal('dom: panels bar matches the host section header metrics', metrics.panelsBar, metrics.hostHeader)
    equal('dom: foot bar matches the host section header metrics', metrics.footBar, metrics.hostHeader)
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

    equal('dom: inline chevron collapses region', { region: s.afterInline.attrs.region, regionArea: s.afterInline.displays.regionArea, header: s.afterInline.headers.region.display }, { region: '1', regionArea: 'none', header: 'flex' })
    equal('dom: panels header expands panel list', { panels: s.afterPanels.attrs.panels, panelList: s.afterPanels.displays.panelList }, { panels: '0', panelList: 'flex' })

    equal('dom: narrow hides the three fold bars', { p: s.narrow.headers.panels.display, r: s.narrow.headers.region.display, f: s.narrow.headers.foot.display }, { p: 'none', r: 'none', f: 'none' })
    equal('dom: narrow hides the inline chevron too', s.narrow.inline.display, 'none')
    equal('dom: narrow forces every segment visible', { panelList: s.narrow.displays.panelList, regionArea: s.narrow.displays.regionArea, footerActions: s.narrow.displays.footerActions }, { panelList: 'flex', regionArea: 'flex', footerActions: 'block' })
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

    equal('dom: dispose cleans every trace', { headers: s.disposed.headers, inline: s.disposed.inline, pins: s.disposed.pins, pinnedAttr: s.disposed.pinnedAttr, parts: s.disposed.parts, attrs: s.disposed.attrs, style: s.disposed.styleAfter, flag: s.disposed.flag }, { headers: 0, inline: 0, pins: 0, pinnedAttr: 0, parts: 0, attrs: [], style: false, flag: false })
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
    equal('dom: standalone bar still collapses the region', { attr: degraded.after.regionAttr, display: degraded.after.regionDisplay }, { attr: '1', display: 'none' })
  } finally {
    const cleanup = await degradedBrowser.close()
    check('dom: degraded chromium fully recycled', cleanup.leftover === 0, cleanup)
    await degradedHarness.close()
  }
}

try {
  await hostChecks()
  if (DOM) {
    await domChecks()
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
