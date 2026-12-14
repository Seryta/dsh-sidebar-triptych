// dsh-sidebar-triptych — browser half.
//
// 1) 把左侧栏切成三段，各插一根折叠条：
//   功能区 = nav._panelList（插件 / 自动化任务 / 上下文洞察 / 更多）
//   工作区 = div._regionArea（工作区 + 会话列表，默认展开）
//   状态区 = div._footerActions（工作区之下、底部「更多」之上的用量卡 / 番茄钟 / 远程控制）
//
// 2) 工作区置顶（收藏）：每个工作区行右侧 hover 出一个星标，置顶的工作区排到
//    列表最前；置顶列表存在 Host 侧（同一份 state），跨设备同步。
//    排序走宿主自己的 `workspaces.insertBefore`（工作区注册表顺序），不手改 React
//    管理的 DOM 顺序——手动移动会被下一次渲染冲掉，靠 CSS order 则会打乱
//    AnimatedRows 的位置测量。
//
// 3) 会话标记未读（只给没有原生能力的旧宿主）：会话行右侧 hover 出一个圆点按钮，
//    点了就在 Host 侧记下这个会话 id，行首出现一枚蓝点；打开会话即清除标记。
//    DSH 0.3 的 `uiSession.sessionStatus` 已经负责未读显示、跨 Client 同步和读取
//    清除；此时插件不再画第二个点、也不写第二份列表，旧数据静默保留给 0.2 回退。
//
// 底部 settingsArea（那行「更多」+ 账号）永远钉在最底下，不参与折叠。
//
// 状态存在 Host 侧（GET/POST /plugins/dsh-sidebar-triptych/state），并通过 SSE
// (/events) 推给所有连上来的浏览器——所以在 A 设备折叠/置顶，B 设备几秒内跟着变。
// 首帧用 localStorage 里的上一次状态上色，避免「先按默认画一次再被服务器纠正」的闪烁；
// Host 仍是唯一权威，SSE / pull 一到就覆盖本地副本。
//
// 纯 DOM 增强：不注册 slot、不改 React 树；折叠靠 <html> 上的 data-dsh-tp-* 属性
// 加一条 !important 规则，React 重渲染不会把状态冲掉；折叠条与置顶控件被重渲染
// 删掉时由 MutationObserver 补回。
window.__ModuleLoader__.load({
  id: 'dsh-sidebar-triptych',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const GLOBAL_FLAG = '__DSH_SIDEBAR_TRIPTYCH__'
    const CSS_ID = 'dsh-sidebar-triptych/css'
    const PART_ATTR = 'data-dsh-tp-part'
    const REGION_TOGGLE_ATTR = 'data-dsh-tp-region-toggle'
    const HEADER_CLASS = 'dsh-tp-h'
    const API = '/plugins/dsh-sidebar-triptych'
    const KEYS = ['panels', 'region', 'foot']
    const DEFAULTS = { panels: true, region: false, foot: true } // true = 折叠
    const LOCAL_KEY = 'dsh-sidebar-triptych/collapsed'
    const PIN_LOCAL_KEY = 'dsh-sidebar-triptych/pinned'
    const UNREAD_LOCAL_KEY = 'dsh-sidebar-triptych/unread'
    const MAX_ID = 200
    const NARROW_PX = 96
    const PIN_SVG =
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M8 1.9l1.76 3.57 3.94.57-2.85 2.78.67 3.92L8 10.9l-3.52 1.84.67-3.92L2.3 6.04l3.94-.57z" ' +
      'stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>'
    const PIN_MARK_SVG =
      '<svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">' +
      '<path d="M8 1.9l1.76 3.57 3.94.57-2.85 2.78.67 3.92L8 10.9l-3.52 1.84.67-3.92L2.3 6.04l3.94-.57z" ' +
      'fill="currentColor"/></svg>'
    const UNREAD_SVG =
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<circle cx="8" cy="8" r="3.4" stroke="currentColor" stroke-width="1.4"/></svg>'
    const UNREAD_ON_SVG =
      '<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">' +
      '<circle cx="8" cy="8" r="3.4" fill="currentColor"/></svg>'
    const LABELS = {
      panels: { text: '功能区', hint: '插件 / 自动化任务 / 上下文洞察 / 更多' },
      region: { text: '工作区', hint: '工作区与会话列表' },
      foot: { text: '状态区', hint: '用量卡 / 番茄钟 / 远程控制（底部「更多」常驻）' },
    }

    const CSS_TEXT = [
      'html[data-dsh-tp-panels="1"] [data-dsh-tp-part="panels"]{display:none!important}',
      'html[data-dsh-tp-region="1"] [data-dsh-tp-part="region"]{display:none!important}',
      'html[data-dsh-tp-foot="1"] [data-dsh-tp-part="foot"]{display:none!important}',
      // 只在插件接管后把状态区推到底部，避免未装载时改动宿主布局
      'html[data-dsh-tp-mounted="1"] [class*="_footArea"]{margin-top:auto!important}',
      // 与宿主「工作区」标题行（_sectionHeader）同度量：36px 高、左 12px、右 1px、
      // 继承宿主字号、label-tertiary、radius-md——三段看上去才是一套行。
      '.dsh-tp-h{box-sizing:border-box;display:flex;align-items:center;gap:4px;flex:none;width:100%;min-width:0;',
      'height:36px;margin:2px 0 4px;padding:0 1px 0 var(--dsh-sidebar-row-padding,12px);border:0;',
      'border-radius:var(--dsw-radius-md,12px);background:transparent;cursor:pointer;',
      'font:inherit;line-height:inherit;letter-spacing:normal;text-align:left;',
      'color:var(--dsw-alias-label-tertiary,#8a8f98);user-select:none;-webkit-user-select:none}',
      '.dsh-tp-h:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));',
      'color:var(--dsw-alias-label-secondary,#b6bcc6)}',
      '.dsh-tp-h:focus-visible{outline:1px solid var(--dsw-alias-border-l3,#5b8def);outline-offset:-1px}',
      '.dsh-tp-h>.dsh-tp-t{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dsh-tp-h>.dsh-tp-c{flex:none;display:flex;align-items:center;justify-content:center;width:16px;height:16px;',
      'transition:transform .16s ease;transform:rotate(0deg)}',
      'html[data-dsh-tp-panels="1"] .dsh-tp-h[data-dsh-tp-key="panels"]>.dsh-tp-c,',
      'html[data-dsh-tp-region="1"] .dsh-tp-h[data-dsh-tp-key="region"]>.dsh-tp-c,',
      'html[data-dsh-tp-foot="1"] .dsh-tp-h[data-dsh-tp-key="foot"]>.dsh-tp-c{transform:rotate(-90deg)}',
      // 功能区收起时只剩折叠条一行，条下留白要对齐宿主自己的段间距（_panelList 的
      // margin-bottom 8px + grid 的 2px 间隔行），否则比宿主节奏多出 4px。
      'html[data-dsh-tp-panels="1"] .dsh-tp-h[data-dsh-tp-key="panels"]{margin-bottom:0}',
      // 窄条（<96px）里藏东西只会得到空栏：折叠条与并入宿主标题行的小箭头都隐藏
      'html[data-dsh-tp-narrow="1"] .dsh-tp-h,html[data-dsh-tp-narrow="1"] .dsh-tp-inline{display:none}',
      // 工作区展开时用宿主自带标题行上的小箭头，不再单独占一条；
      // 只有真的插上了那个箭头（data-dsh-tp-inline=1）才隐藏独立条——
      // 宿主改版导致 sectionHeader 失配时，独立条要留下来兜底。
      'html[data-dsh-tp-region="0"][data-dsh-tp-inline="1"] .dsh-tp-h[data-dsh-tp-key="region"]{display:none}',
      '.dsh-tp-inline{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;',
      'margin-left:2px;border:0;border-radius:4px;background:transparent;color:inherit;cursor:pointer;padding:0}',
      '.dsh-tp-inline:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}',
      '.dsh-tp-inline>svg{transition:transform .16s ease}',
      // 宿主「工作区」标题行整行可点（标签与行内空白），行内控件照旧只做自己的事；
      // 悬停反馈跟着宿主的 hover 底色走，鼠标在按钮/输入框上时不亮整行。
      '[data-dsh-tp-region-toggle="1"]{cursor:pointer}',
      'html[data-dsh-tp-inline="1"] [data-dsh-tp-region-toggle="1"]:hover:not(:has(button:hover,input:hover)){',
      'background-color:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}',
      // 工作区行里的置顶星标：宿主 _rowActions 本来就只在 hover / menuOpen / 触屏时显示，
      // 放进这个容器就能白拿同一套显隐，不用自己算 hover。
      '.dsh-tp-pin{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;',
      'padding:0;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8f98);',
      'cursor:pointer;line-height:0}',
      '.dsh-tp-pin:hover{color:var(--dsw-alias-label-secondary,#b6bcc6);',
      'background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}',
      '.dsh-tp-pin:focus-visible{outline:1px solid var(--dsw-alias-border-l3,#5b8def);outline-offset:-1px}',
      '.dsh-tp-pin[data-pinned="1"]{color:var(--dsw-alias-state-business-primary,#5b8def)}',
      '.dsh-tp-pin[data-pinned="1"] svg path{fill:currentColor}',
      '.dsh-tp-pin svg{display:block}',
      '.dsh-tp-pinmark{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:20px;',
      'margin-left:6px;color:var(--dsw-alias-state-business-primary,#5b8def)}',
      // 窄条里没有工作区行，也不该冒星标
      'html[data-dsh-tp-narrow="1"] .dsh-tp-pin,html[data-dsh-tp-narrow="1"] .dsh-tp-pinmark{display:none}',
      // 会话未读：行尾按钮沿用置顶星标的尺寸与显隐（宿主 _rowActions 只在 hover /
      // menuOpen / 触屏时显示），行首圆点占用宿主自己的 16px 状态位。
      '.dsh-tp-unread{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;',
      'padding:0;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary,#8a8f98);',
      'cursor:pointer;line-height:0}',
      '.dsh-tp-unread:hover{color:var(--dsw-alias-label-secondary,#b6bcc6);',
      'background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}',
      '.dsh-tp-unread:focus-visible{outline:1px solid var(--dsw-alias-border-l3,#5b8def);outline-offset:-1px}',
      '.dsh-tp-unread[data-unread="1"]{color:var(--dsw-alias-state-business-primary,#5b8def)}',
      '.dsh-tp-unread svg{display:block}',
      // 未读圆点画在行自己身上（绝对定位伪元素）：不往宿主的状态位里塞节点，
      // 行重渲染不会把它冲掉，宿主状态位有没有别人都不影响它显示。
      // 位置 = 宿主 padding-inline-start 再往右 5px，正好落在那 16px 状态位的中间。
      '[data-dsh-tp-unread="1"]{position:relative}',
      '[data-dsh-tp-unread="1"]::before{content:"";position:absolute;top:50%;margin-top:-3px;',
      'inset-inline-start:calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,0px) + var(--dsh-workspace-indent,0px) + 5px);',
      'width:6px;height:6px;border-radius:50%;pointer-events:none;',
      'background:var(--dsw-alias-state-business-primary,#5b8def)}',
      // 已归档的行宿主不做标记，未读点也跟随隐藏。
      '[class*="_archived"][data-dsh-tp-unread="1"]::before{display:none}',
      'html[data-dsh-tp-narrow="1"] .dsh-tp-unread{display:none}',
      // 首次状态就绪前不露出折叠条，避免「先画错位置再被纠正」
      'html[data-dsh-tp-boot="1"] .dsh-tp-h{visibility:hidden}',
    ].join('')

    function injectCss() {
      if (typeof document === 'undefined') return
      if (document.querySelector('style[data-plugin-css="' + CSS_ID + '"]')) return
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-sidebar-triptych'
      tag.dataset.pluginCss = CSS_ID
      tag.textContent = CSS_TEXT
      ;(document.head || document.documentElement).appendChild(tag)
    }

    function classMatches(el, suffix) {
      const cls = el && typeof el.className === 'string' ? el.className : ''
      if (cls === '') return false
      return new RegExp('(^|\\s)[A-Za-z0-9_-]*_' + suffix + '(\\s|$)').test(cls)
    }

    function findBySuffixIn(scope, suffix) {
      if (!scope) return null
      const loose = scope.querySelectorAll('[class*="_' + suffix + '"]')
      for (const el of loose) if (classMatches(el, suffix)) return el
      return null
    }

    function findBySuffix(suffix) {
      return findBySuffixIn(document, suffix)
    }

    /** 置顶项归一化：{ id, before }；宿主与本地种子用同一套规则。 */
    function normalizePins(input) {
      const out = []
      const seen = new Set()
      if (!Array.isArray(input)) return out
      for (const entry of input) {
        // Capacity is enforced on Host mutations; historical state must stay readable.
        const rawId = typeof entry === 'string' ? entry : entry && typeof entry === 'object' ? entry.id : undefined
        const rawBefore = entry && typeof entry === 'object' ? entry.before : null
        if (typeof rawId !== 'string') continue
        const id = rawId.trim()
        if (id === '' || id.length > MAX_ID || seen.has(id)) continue
        let before = null
        if (typeof rawBefore === 'string') {
          const trimmed = rawBefore.trim()
          if (trimmed !== '' && trimmed !== id && trimmed.length <= MAX_ID) before = trimmed
        }
        seen.add(id)
        out.push({ id, before })
      }
      return out
    }

    /** Host-owned restore tasks keep their token until the exact task is acknowledged. */
    function normalizeRestoring(input) {
      if (!Array.isArray(input)) return []
      const seen = new Set()
      const out = []
      for (const entry of input) {
        if (!entry || typeof entry.token !== 'string' || entry.token === '') continue
        const pin = normalizePins([entry])[0]
        if (!pin || seen.has(pin.id)) continue
        seen.add(pin.id)
        out.push({ ...pin, token: entry.token })
      }
      return out
    }

    /** Unread session ids: strings today, `{ id }` accepted so an old seed still colors. */
    function normalizeUnread(input) {
      const out = []
      const seen = new Set()
      if (!Array.isArray(input)) return out
      for (const entry of input) {
        const raw = typeof entry === 'string' ? entry : entry && typeof entry === 'object' ? entry.id : undefined
        if (typeof raw !== 'string') continue
        const id = raw.trim()
        if (id === '' || id.length > MAX_ID || seen.has(id)) continue
        seen.add(id)
        out.push(id)
      }
      return out
    }

    /**
     * 0.3 的宿主把 Session 阅读状态做成 `uiSession.sessionStatus`；只有真的能
     * `mark()` 时才把未读交给它。旧宿主 / 降级装配拿不到这个服务，继续用插件
     * 自己的持久列表。
     */
    function nativeUnreadStatus(ctx) {
      try {
        if (!ctx || typeof ctx.get !== 'function') return null
        const status = ctx.get('uiSession.sessionStatus')
        if (status && typeof status.mark === 'function') return status
        const parent = ctx.get('uiSession')
        const nested = parent && parent.sessionStatus
        return nested && typeof nested.mark === 'function' ? nested : null
      } catch {
        return null
      }
    }

    function start(ctx) {
      if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}
      if (!window.__ModuleLoader__ || window[GLOBAL_FLAG]) return () => {}
      window[GLOBAL_FLAG] = true

      injectCss()

      const root = document.documentElement
      let collapsed = readLocalState()
      let pinned = readLocalPins()
      let nativeUnread = nativeUnreadStatus(ctx)
      let unread = nativeUnread ? [] : readLocalUnread()
      let serverCollapsed = { ...collapsed }
      let serverPins = pinned
      let serverUnread = nativeUnread ? [] : unread
      let restoring = []
      let supportsRestoring = false
      // Older Hosts still get local retry during this lifetime; only new Hosts
      // can carry the restore across a page refresh or another Client.
      let legacyRestoring = []
      let pendingPosts = []
      let postTail = Promise.resolve()
      let sortGeneration = 0
      let sortRunning = false
      let retryAfter = 0
      let retryTimer = 0
      let promoteId = null
      let registrySource = null
      let unsubscribeRegistry = null
      const lifetime = new AbortController()
      let rev = -1
      // Local seeds color the first frame but never authorize registry mutations.
      let synced = false
      let reorderWarned = false
      let narrow = false
      let disposed = false
      let es = null
      let eventsConnected = false
      let lastErrorPullAt = 0
      let raf = 0
      let ro = null
      let observedShell = null
      let observer = null
      let observedDomTarget = null
      let syncing = false
      let booting = true

      function scheduleRetry(delayMs = 1550) {
        if (disposed) return
        if (retryTimer) window.clearTimeout(retryTimer)
        retryTimer = window.setTimeout(() => {
          retryTimer = 0
          if (disposed) return
          enforcePinnedOrder()
        }, delayMs)
      }

      root.setAttribute('data-dsh-tp-mounted', '1')
      root.setAttribute('data-dsh-tp-boot', '1')

      /** 上一次已知状态，用作首帧上色（Host 仍是权威）。 */
      function readLocalState() {
        try {
          const raw = window.localStorage.getItem(LOCAL_KEY)
          if (!raw) return { ...DEFAULTS }
          const parsed = JSON.parse(raw)
          const out = { ...DEFAULTS }
          for (const key of KEYS) if (typeof parsed[key] === 'boolean') out[key] = parsed[key]
          return out
        } catch {
          return { ...DEFAULTS }
        }
      }

      function persistLocal() {
        try {
          window.localStorage.setItem(LOCAL_KEY, JSON.stringify(collapsed))
        } catch {
          /* 隐私模式 / 存储被禁：只是少了首帧种子，不影响功能 */
        }
      }

      function readLocalPins() {
        try {
          return normalizePins(JSON.parse(window.localStorage.getItem(PIN_LOCAL_KEY) || '[]'))
        } catch {
          return []
        }
      }

      function persistLocalPins() {
        try {
          window.localStorage.setItem(PIN_LOCAL_KEY, JSON.stringify(pinned))
        } catch {
          /* 同 persistLocal */
        }
      }

      function readLocalUnread() {
        try {
          return normalizeUnread(JSON.parse(window.localStorage.getItem(UNREAD_LOCAL_KEY) || '[]'))
        } catch {
          return []
        }
      }

      function persistLocalUnread() {
        try {
          window.localStorage.setItem(UNREAD_LOCAL_KEY, JSON.stringify(unread))
        } catch {
          /* 同 persistLocal */
        }
      }

      /** 0.3 原生未读可用时，插件不再画点或写列表；旧 localStorage 副本静默保留。 */
      function nativeUnreadActive() {
        nativeUnread = nativeUnreadStatus(ctx)
        return !!nativeUnread
      }

      function clearBootFlag() {
        if (disposed || !booting) return
        booting = false
        root.removeAttribute('data-dsh-tp-boot')
      }
      function applyAria(effective) {
        for (const header of document.querySelectorAll('.' + HEADER_CLASS)) {
          const key = header.dataset.dshTpKey
          if (!key || !(key in effective)) continue
          header.setAttribute('aria-expanded', effective[key] ? 'false' : 'true')
        }
        const inline = document.querySelector('.dsh-tp-inline')
        if (inline) inline.setAttribute('aria-expanded', effective.region ? 'false' : 'true')
      }

      function paint() {
        if (disposed) return
        const effective = narrow ? { panels: false, region: false, foot: false } : collapsed
        for (const key of KEYS) root.setAttribute('data-dsh-tp-' + key, effective[key] ? '1' : '0')
        root.setAttribute('data-dsh-tp-narrow', narrow ? '1' : '0')
        applyAria(effective)
        paintPins()
        paintUnread()
        persistLocal()
      }

      function pinsAfter(pins, body) {
        let next = pins
        if (body.pin) next = [{ ...body.pin }, ...next.filter((entry) => entry.id !== body.pin.id)]
        if (body.unpin) next = next.filter((entry) => entry.id !== body.unpin.id)
        return next
      }

      /** 一个未读标记 / 清除叠加在当前集合上；乐观更新与旧 Host 兜底共用。 */
      function unreadAfter(list, body) {
        let next = list
        if (body.unread && !next.includes(body.unread.id)) next = [...next, body.unread.id]
        if (body.read) next = next.filter((id) => id !== body.read.id)
        return next
      }

      /** A response updates the base; queued clicks remain layered over it. */
      function paintPendingState() {
        if (disposed) return
        collapsed = { ...serverCollapsed }
        pinned = serverPins
        let nextUnread = serverUnread
        for (const { body } of pendingPosts) {
          if (body.collapsed) Object.assign(collapsed, body.collapsed)
          pinned = pinsAfter(pinned, body)
          nextUnread = unreadAfter(nextUnread, body)
        }
        unread = nextUnread
        persistLocalPins()
        if (!nativeUnreadActive()) persistLocalUnread()
        paint()
      }

      function applyServer(state) {
        if (disposed || !state || typeof state !== 'object') return
        if (typeof state.rev === 'number') {
          if (state.rev < rev) return
          rev = state.rev
        }
        const previous = JSON.stringify([serverPins, restoring])
        for (const key of KEYS) {
          const value = state.collapsed && state.collapsed[key]
          if (typeof value === 'boolean') serverCollapsed[key] = value
        }
        // A Host predating pins must not erase the local seed.
        if (Array.isArray(state.pinned)) serverPins = normalizePins(state.pinned)
        if (Array.isArray(state.unread)) serverUnread = normalizeUnread(state.unread)
        if (Array.isArray(state.restoring)) {
          supportsRestoring = true
          restoring = normalizeRestoring(state.restoring)
          legacyRestoring = []
        }
        if (previous !== JSON.stringify([serverPins, restoring])) sortGeneration += 1
        synced = true
        clearBootFlag()
        paintPendingState()
        schedule()
      }

      async function pull() {
        if (disposed) return
        try {
          const res = await fetch(API + '/state', {
            credentials: 'same-origin', cache: 'no-store', signal: lifetime.signal,
          })
          if (disposed) return
          if (res.ok) {
            const state = await res.json()
            if (!disposed) applyServer(state)
          }
        } catch {
          /* Offline or disposed: the next live pull/SSE can reconcile. */
        } finally {
          if (!disposed) clearBootFlag()
        }
      }

      /** One mutation writer preserves click order, including restore acknowledgements. */
      function postState(body, guard = null, legacyRestore = null) {
        if (disposed) return Promise.resolve(false)
        const job = { body }
        pendingPosts.push(job)
        sortGeneration += 1
        paintPendingState()
        const execute = async () => {
          if (disposed || (guard && !guard())) return false
          try {
            const res = await fetch(API + '/state', {
              method: 'POST', credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body), signal: lifetime.signal,
            })
            if (disposed) return false
            if (!res.ok) {
              // In particular, 409 must remove a rejected optimistic pin/unpin.
              await pull()
              return false
            }
            const state = await res.json()
            if (disposed) return false
            applyServer(state)
            if (!Array.isArray(state.pinned)) serverPins = pinsAfter(serverPins, body)
            if (!Array.isArray(state.unread)) serverUnread = unreadAfter(serverUnread, body)
            if (body.pin) {
              promoteId = body.pin.id
              legacyRestoring = legacyRestoring.filter((entry) => entry.id !== body.pin.id)
            }
            if (legacyRestore && !supportsRestoring) {
              legacyRestoring = [...legacyRestoring.filter((entry) => entry.id !== legacyRestore.id), legacyRestore]
            }
            return true
          } catch {
            return false
          }
        }
        const request = postTail.then(execute)
        const settled = request.finally(() => {
          pendingPosts = pendingPosts.filter((entry) => entry !== job)
          if (disposed) return
          sortGeneration += 1
          paintPendingState()
          schedule()
        })
        postTail = settled.catch(() => false)
        return settled
      }

      function toggle(key) {
        if (disposed || narrow) return
        postState({ collapsed: { [key]: !collapsed[key] } })
      }

      // ---------- 工作区置顶（收藏） ----------

      /** 工作区行的 id 来自宿主自己的 data-row-key="workspace:<id>"。 */
      function workspaceRowId(row) {
        const key = row && row.getAttribute ? row.getAttribute('data-row-key') : null
        if (typeof key !== 'string' || !key.startsWith('workspace:')) return ''
        return key.slice('workspace:'.length).trim()
      }

      /** 侧栏工作区区里的真实工作区行（排除搜索树与未分组桶）。 */
      function findWorkspaceRows() {
        const region = findBySuffix('regionArea')
        if (!region) return []
        const out = []
        for (const row of region.querySelectorAll('[data-row-key^="workspace:"]')) {
          if (!classMatches(row, 'projectRow')) continue
          if (row.closest('[class*="_searchTree"]')) continue
          const id = workspaceRowId(row)
          if (id === '') continue
          out.push({ id, row })
        }
        return out
      }

      /** 工作区注册表顺序的唯一官方入口（宿主 client 服务）。 */
      function workspaceService() {
        try {
          if (ctx && typeof ctx.get === 'function') return ctx.get('workspaces')
        } catch {
          /* 服务不存在 / 装配降级：只做标记，不动顺序 */
        }
        return undefined
      }

      /** Registry snapshots own global order; DOM rows may be nested or absent. */
      function registry() {
        if (disposed) return null
        const service = workspaceService()
        const source = service && service.list
        if (!source || typeof source.getSnapshot !== 'function' || typeof source.subscribe !== 'function'
          || typeof service.insertBefore !== 'function') {
          warnReorder('host workspace registry unavailable')
          return null
        }
        if (registrySource !== source) {
          if (unsubscribeRegistry) unsubscribeRegistry()
          registrySource = source
          unsubscribeRegistry = source.subscribe(() => {
            if (disposed) return
            sortGeneration += 1
            schedule()
          })
        }
        const snapshot = source.getSnapshot()
        // Pending or disconnected projections cannot prove that a restore
        // source/anchor was deleted. Keep its durable task until a live baseline.
        if (!snapshot || snapshot.phase !== 'ready' || snapshot.state !== 'idle'
          || !Array.isArray(snapshot.items)) return null
        return { service, ids: snapshot.items.map((entry) => entry.workspaceId) }
      }

      function currentRestore(task) {
        if (disposed || serverPins.some((entry) => entry.id === task.id)) return false
        const tasks = task.token === null ? legacyRestoring : restoring
        return tasks.some((entry) => entry.id === task.id && entry.token === task.token)
      }

      /** Plan exactly one step from the latest registry and confirmed Host state. */
      function nextSortStep(ids) {
        const pins = new Set(serverPins.map((entry) => entry.id))
        const task = [...restoring, ...legacyRestoring].find((entry) => !pins.has(entry.id))
        if (task) {
          const before = task.before !== null && ids.includes(task.before) && !pins.has(task.before) ? task.before : null
          const at = ids.indexOf(task.id)
          const placed = at < 0 || (before === null ? at === ids.length - 1 : ids[at + 1] === before)
          return { kind: placed ? 'restored' : 'move', id: task.id, before, task }
        }
        if (promoteId !== null) {
          if (!pins.has(promoteId) || !ids.includes(promoteId) || ids[0] === promoteId) promoteId = null
          else return { kind: 'move', id: promoteId, before: ids[0] }
        }
        // Moving the FIRST misplaced pin preserves manual order among pins:
        // U,P,Q,V -> P,U,Q,V -> P,Q,U,V, without capturing a multi-await plan.
        const ordinary = ids.findIndex((id) => !pins.has(id))
        if (ordinary < 0) return null
        const misplaced = ids.slice(ordinary + 1).find((id) => pins.has(id))
        return misplaced ? { kind: 'move', id: misplaced, before: ids[ordinary] } : null
      }

      /** One worker owns every registry mutation, including durable restoration. */
      async function sortWorkspaces() {
        if (disposed || sortRunning || !synced || pendingPosts.length || Date.now() < retryAfter) return
        sortRunning = true
        const startedGeneration = sortGeneration
        try {
          while (!disposed && pendingPosts.length === 0) {
            const current = registry()
            if (!current) return
            const step = nextSortStep(current.ids)
            if (!step) return
            const generation = sortGeneration
            if (step.task && !currentRestore(step.task)) continue
            if (step.kind === 'restored') {
              if (step.task.token === null) {
                legacyRestoring = legacyRestoring.filter((entry) => entry !== step.task)
                sortGeneration += 1
              } else {
                const acknowledged = await postState(
                  { restored: { id: step.id, token: step.task.token } },
                  () => currentRestore(step.task),
                )
                if (disposed) return
                if (!acknowledged) { retryAfter = Date.now() + 1500; scheduleRetry(1550); return }
              }
              continue
            }
            // Check again immediately before the only external mutation. A
            // completed old request is followed by a fresh plan, never an old tail.
            if (disposed || generation !== sortGeneration || pendingPosts.length) continue
            await current.service.insertBefore(step.id, step.before === null ? undefined : step.before)
            if (disposed) return
            const after = registry()
            if (!after || after.ids.join('\0') === current.ids.join('\0')) return
          }
        } catch (error) {
          if (!disposed) {
            retryAfter = Date.now() + 1500
            scheduleRetry(1550)
            warnReorder(error)
          }
        } finally {
          sortRunning = false
          if (!disposed && startedGeneration !== sortGeneration) schedule()
        }
      }

      function warnReorder(error) {
        if (reorderWarned) return
        reorderWarned = true
        console.warn('[dsh-sidebar-triptych] workspace reorder failed:', error && error.message ? error.message : error)
      }

      function makePinButton(id) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'dsh-tp-pin'
        btn.dataset.dshTpPinId = id
        btn.dataset.pinned = '0'
        btn.innerHTML = PIN_SVG
        btn.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          togglePin(id)
        })
        return btn
      }

      function makePinMark() {
        const mark = document.createElement('span')
        mark.className = 'dsh-tp-pinmark'
        mark.setAttribute('aria-hidden', 'true')
        mark.innerHTML = PIN_MARK_SVG
        return mark
      }

      /** 把星标与置顶标记对齐到当前 DOM；可重复调用（重渲染后补回）。 */
      function paintPins() {
        if (disposed) return
        const rows = findWorkspaceRows()
        const ids = new Set(rows.map((entry) => entry.id))
        const pinnedIds = new Set(pinned.map((entry) => entry.id))

        // 行没了 / 被移到搜索树里：把注入节点一起清掉
        for (const el of document.querySelectorAll('.dsh-tp-pin, .dsh-tp-pinmark')) {
          const row = el.closest('[data-row-key^="workspace:"]')
          const id = workspaceRowId(row)
          if (id === '' || !ids.has(id)) el.remove()
        }

        for (const { id, row } of rows) {
          const on = pinnedIds.has(id)
          const actions = findBySuffixIn(row, 'rowActions')
          if (actions) {
            let button = actions.querySelector('.dsh-tp-pin')
            if (!button) {
              button = makePinButton(id)
              actions.appendChild(button)
            }
            button.dataset.dshTpPinId = id
            button.dataset.pinned = on ? '1' : '0'
            button.setAttribute('aria-pressed', on ? 'true' : 'false')
            button.title = on ? '取消置顶工作区' : '置顶工作区（收藏）'
            button.setAttribute('aria-label', on ? '取消置顶工作区' : '置顶工作区')
          }

          const text = findBySuffixIn(row, 'projectText')
          let mark = row.querySelector('.dsh-tp-pinmark')
          if (on) {
            if (!mark) {
              mark = makePinMark()
              if (text) text.after(mark)
              else row.appendChild(mark)
            } else if (text && mark.previousElementSibling !== text) {
              text.after(mark)
            }
            row.setAttribute('data-dsh-tp-pinned', '1')
          } else {
            if (mark) mark.remove()
            row.removeAttribute('data-dsh-tp-pinned')
          }
        }
      }

      /** Clicks only enqueue state mutations; the single worker owns sorting. */
      function togglePin(id) {
        if (disposed || narrow) return
        const index = pinned.findIndex((entry) => entry.id === id)
        if (index >= 0) {
          postState({ unpin: { id } }, null, { ...pinned[index], token: null })
          return
        }
        const current = registry()
        const order = current ? current.ids : []
        const pinnedIds = new Set(pinned.map((entry) => entry.id))
        const at = order.indexOf(id)
        const before = at < 0 ? null : order.slice(at + 1).find((other) => !pinnedIds.has(other)) || null
        postState({ pin: { id, before } })
      }

      // ---------- 会话未读 ----------

      /** 会话行的 id 来自宿主自己的 data-row-key="session:<id>"。 */
      function sessionRowId(row) {
        const key = row && row.getAttribute ? row.getAttribute('data-row-key') : null
        if (typeof key !== 'string' || !key.startsWith('session:')) return ''
        return key.slice('session:'.length).trim()
      }

      /** 侧栏工作区区里的真实会话行；搜索结果走 `_searchResultRow`，是另一套行。 */
      function findSessionRows() {
        const region = findBySuffix('regionArea')
        if (!region) return []
        const out = []
        for (const row of region.querySelectorAll('[data-row-key^="session:"]')) {
          if (!classMatches(row, 'sessionRow')) continue
          if (row.closest('[class*="_searchTree"]')) continue
          const id = sessionRowId(row)
          if (id === '') continue
          out.push({ id, row })
        }
        return out
      }

      function makeUnreadButton(id) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'dsh-tp-unread'
        btn.dataset.dshTpUnreadId = id
        btn.dataset.unread = '0'
        btn.innerHTML = UNREAD_SVG
        btn.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          toggleUnread(id)
        })
        return btn
      }

      /** 把未读圆点与行尾按钮对齐到当前 DOM；可重复调用（重渲染后补回）。 */
      function paintUnread() {
        if (disposed) return
        if (nativeUnreadActive()) {
          for (const el of document.querySelectorAll('.dsh-tp-unread')) el.remove()
          for (const el of document.querySelectorAll('[data-dsh-tp-unread]')) el.removeAttribute('data-dsh-tp-unread')
          return
        }
        const rows = findSessionRows()
        const ids = new Set(rows.map((entry) => entry.id))
        const unreadIds = new Set(unread)

        // 行没了 / 被移进搜索树：注入节点一起清掉
        for (const el of document.querySelectorAll('.dsh-tp-unread')) {
          const row = el.closest('[data-row-key^="session:"]')
          const id = sessionRowId(row)
          if (id === '' || !ids.has(id)) el.remove()
        }

        for (const { id, row } of rows) {
          const on = unreadIds.has(id)
          // 草稿占位行没有动作区（宿主也不给它状态位），不放标记也不给入口。
          const actions = findBySuffixIn(row, 'rowActions')
          if (!actions) {
            row.removeAttribute('data-dsh-tp-unread')
            continue
          }
          if (on) row.setAttribute('data-dsh-tp-unread', '1')
          else row.removeAttribute('data-dsh-tp-unread')
          let button = actions.querySelector('.dsh-tp-unread')
          if (!button) {
            button = makeUnreadButton(id)
            actions.appendChild(button)
          }
          const state = on ? '1' : '0'
          button.dataset.dshTpUnreadId = id
          if (button.dataset.unread !== state) {
            button.dataset.unread = state
            button.innerHTML = on ? UNREAD_ON_SVG : UNREAD_SVG
          }
          button.setAttribute('aria-pressed', on ? 'true' : 'false')
          button.title = on ? '取消未读标记' : '标记为未读'
          button.setAttribute('aria-label', on ? '取消未读标记' : '标记为未读')
        }
      }

      function toggleUnread(id) {
        if (disposed || narrow || id === '' || nativeUnreadActive()) return
        postState(unread.includes(id) ? { read: { id } } : { unread: { id } })
      }

      /** 打开会话 = 读过了。行内动作区（菜单 / 置顶 / 这个未读按钮）不算打开。 */
      function markRead(id) {
        if (disposed || id === '' || nativeUnreadActive() || !unread.includes(id)) return
        postState({ read: { id } })
      }

      function activatedSessionRow(target) {
        if (!target || typeof target.closest !== 'function') return null
        const row = target.closest('[data-row-key^="session:"]')
        if (!row || !classMatches(row, 'sessionRow')) return null
        if (target.closest('[class*="_rowActions"]')) return null
        return row
      }

      function onSessionClick(event) {
        const row = activatedSessionRow(event.target)
        if (row) markRead(sessionRowId(row))
      }

      function onSessionKeydown(event) {
        if (event.key !== 'Enter' && event.key !== ' ') return
        const row = activatedSessionRow(event.target)
        if (row && event.target === row) markRead(sessionRowId(row))
      }

      function enforcePinnedOrder() {
        // Subscribe even when no items are pinned; a later snapshot can arrive
        // without any DOM mutation (flat view, collapsed tree, or another tab).
        registry()
        sortWorkspaces()
      }

      function openEvents() {
        if (disposed || typeof EventSource !== 'function') return
        try {
          es = new EventSource(API + '/events', { withCredentials: true })
          es.onopen = () => {
            if (disposed) return
            eventsConnected = true
            // 重连成功后清零 onerror 的 10s 兜底节流，下一次断线可以立即补拉。
            lastErrorPullAt = 0
          }
          es.addEventListener('state', (event) => {
            if (disposed) return
            eventsConnected = true
            try {
              applyServer(JSON.parse(event.data))
            } catch {
              /* 坏包忽略 */
            }
          })
          es.onerror = () => {
            eventsConnected = false
            if (disposed || document.hidden) return
            /* EventSource 自己会重连；这里只拉一次兜底 */
            const now = Date.now()
            if (now - lastErrorPullAt < 10000) return
            lastErrorPullAt = now
            pull()
          }
        } catch {
          es = null
          eventsConnected = false
        }
      }

      function makeHeader(key) {
        const meta = LABELS[key]
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = HEADER_CLASS
        btn.dataset.dshTpKey = key
        btn.title = meta.hint + '（点击折叠 / 展开）'
        btn.setAttribute('aria-label', meta.text)
        btn.setAttribute('aria-expanded', collapsed[key] ? 'false' : 'true')

        const label = document.createElement('span')
        label.className = 'dsh-tp-t'
        label.textContent = meta.text

        const chevron = document.createElement('span')
        chevron.className = 'dsh-tp-c'
        chevron.innerHTML =
          '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">' +
          '<path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
          '</svg>'

        btn.appendChild(label)
        btn.appendChild(chevron)
        btn.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          toggle(key)
        })
        return btn
      }

      /** 取该段已存在的折叠条（认 `parent` 下的那一根），同名残片顺手清掉。 */
      function adoptHeader(key, parent) {
        let header = null
        for (const el of document.querySelectorAll('.' + HEADER_CLASS)) {
          if (el.dataset.dshTpKey !== key) continue
          if (!header && el.parentNode === parent) header = el
          else el.remove()
        }
        return header || makeHeader(key)
      }

      /**
       * 折叠条放进容器内部当第一行。
       * 宿主 0.2.2-rc.3 起，侧栏滚动视口 `_scrollArea` 是 CSS grid，行/列都用
       * grid-row / grid-column 显式钉住（`_panelList` = 第 2 行、`_regionArea` = 第 4 行）；
       * 插在它们前面的兄弟节点会被自动排进最左那条 4px 的装订线列，
       * 折叠条于是只剩几像素宽、标签被压成 0 宽——看起来就是「隐形的小块」。
       * 进容器内部（两者都是 flex 列）才拿得到整行宽度。
       */
      function placeHeaderIn(key, container) {
        if (!container) return false
        const header = adoptHeader(key, container)
        if (container.firstElementChild !== header) container.insertBefore(header, container.firstElementChild)
        return true
      }

      /**
       * 折叠条插在目标前面的「兄弟」位置。
       * 只给状态区用：`_footArea` 一直是 flex 列，插在前面是安全的；
       * 而 flex 里的兄弟本来就占整行，不需要进容器内部。
       */
      function placeHeaderBefore(key, target) {
        if (!target || !target.parentNode) return false
        const parent = target.parentNode
        const header = adoptHeader(key, parent)
        if (header.nextElementSibling !== target) parent.insertBefore(header, target)
        return true
      }

      function mark(el, part, desiredParts) {
        if (!el) return
        if (desiredParts) desiredParts.set(el, part)
        if (el.getAttribute(PART_ATTR) !== part) el.setAttribute(PART_ATTR, part)
      }

      /**
       * 折叠条留在原地，容器的其余子节点才是被折叠的内容。
       * 只在容器的直接子节点上打标记：React 换掉子节点后，下一次 sync 会重标。
       */
      function markContent(container, part, desiredParts) {
        if (!container) return
        for (const child of Array.from(container.children)) {
          if (child.classList && child.classList.contains(HEADER_CLASS)) continue
          mark(child, part, desiredParts)
        }
      }

      function inlineChevron() {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'dsh-tp-inline'
        btn.title = '折叠工作区'
        btn.setAttribute('aria-label', '折叠工作区')
        btn.setAttribute('aria-expanded', collapsed.region ? 'false' : 'true')
        btn.innerHTML =
          '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">' +
          '<path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
          '</svg>'
        btn.addEventListener('click', (event) => {
          event.preventDefault()
          event.stopPropagation()
          toggle('region')
        })
        return btn
      }

      /**
       * 宿主「工作区」标题行本身也是折叠入口：点标签或行内空白处 = 折叠 / 展开。
       * 行内控件（搜索、视图选项、新建工作区、并进来的小箭头）各做各的，不抢；
       * 也不阻止冒泡——宿主的 document 级「点外部关闭菜单」还要照常收到这次点击。
       */
      function onRegionHeaderClick(event) {
        const header = event.currentTarget
        const label = header.querySelector('[class*="_sectionLabel"]')
        const target = event.target
        if (target !== header && !(label && label.contains(target))) return
        toggle('region')
      }

      function placeInlineToggle(region) {
        const header = region ? region.querySelector('[class*="_sectionHeader"]') : null
        const existing = document.querySelector('.dsh-tp-inline')
        if (!header) {
          if (existing) existing.remove()
          return false
        }
        // 监听挂在宿主节点上：节点被 React 重建时属性一起消失，下一次 sync 重新挂。
        // 属性同时是 CSS 钩子（cursor / hover 反馈）。
        if (header.getAttribute(REGION_TOGGLE_ATTR) !== '1') {
          header.setAttribute(REGION_TOGGLE_ATTR, '1')
          header.addEventListener('click', onRegionHeaderClick)
        }
        if (existing && existing.parentNode === header) return true
        if (existing) existing.remove()
        header.appendChild(inlineChevron())
        return true
      }

      /** 侧栏宽度变化要能立刻响应；shell 换了（重挂载）就重新绑定。 */
      function ensureResizeObserver(shell) {
        if (typeof ResizeObserver !== 'function' || !shell) return
        if (!ro) ro = new ResizeObserver(() => schedule())
        if (observedShell === shell) return
        ro.disconnect()
        ro.observe(shell)
        observedShell = shell
      }

      /** 查找同时包含侧栏各段的最小非 body 祖先，用来把 MutationObserver 收窄到侧栏。 */
      function findSidebarRoot(panels, region, foot) {
        const nodes = [panels, region, foot].filter(Boolean)
        if (nodes.length === 0) return null
        if (nodes.length === 1) {
          const p = nodes[0].parentElement
          return p && p !== document.body && p !== document.documentElement ? p : nodes[0]
        }
        let cur = nodes[0]
        while (cur && cur !== document.body && cur !== document.documentElement) {
          if (nodes.every((n) => cur.contains(n))) return cur
          cur = cur.parentElement
        }
        return null
      }

      function bindMutationObserver(target) {
        if (!observer || !target || target === observedDomTarget) return
        try {
          observer.disconnect()
          observer.observe(target, { childList: true, subtree: true })
          observedDomTarget = target
        } catch {
          /* noop */
        }
      }

      function sync() {
        if (disposed) return
        syncing = true
        try {
          const fallbackRoot = document.body || document.documentElement
          const narrowed =
            observedDomTarget &&
            observedDomTarget !== document.body &&
            observedDomTarget !== document.documentElement &&
            observedDomTarget.isConnected
              ? observedDomTarget
              : null
          let scope = narrowed || document
          let panels = findBySuffixIn(scope, 'panelList')
          let region = findBySuffixIn(scope, 'regionArea')
          let foot = findBySuffixIn(scope, 'footArea')
          // 侧栏整棵重挂载时脱离旧引用：回退全文档重找，避免永久失联
          if (scope !== document && !panels && !region && !foot) {
            scope = document
            panels = findBySuffix('panelList')
            region = findBySuffix('regionArea')
            foot = findBySuffix('footArea')
          }
          // 只在状态区内找 footerActions：主区组件（如 user-questions）也有同名后缀
          const footerActions = foot ? findBySuffixIn(foot, 'footerActions') : findBySuffixIn(scope, 'footerActions')
          const settingsArea = findBySuffixIn(scope, 'settingsArea')
          const shell = (region && region.parentElement) || (foot && foot.parentElement) || null
          const sidebarRoot = findSidebarRoot(panels, region, foot)
          bindMutationObserver(sidebarRoot || fallbackRoot)

          // 状态区：优先进 footArea 里的 footerActions；没有就按位置收 footArea 里除设置行以外的块
          let footTargets = []
          if (footerActions) {
            footTargets = [footerActions]
          } else if (foot) {
            for (const child of Array.from(foot.children)) {
              const tag = child.tagName
              if (tag !== 'SCRIPT' && tag !== 'STYLE' && tag !== 'LINK' && child !== settingsArea) footTargets.push(child)
            }
          }

          // 增量校对标记：只清除已失效的旧标记，避免每次同步全删全写导致无谓样式重算
          const desiredParts = new Map()
          const placed = new Set()
          if (placeHeaderIn('panels', panels)) {
            markContent(panels, 'panels', desiredParts)
            placed.add('panels')
          }
          if (placeHeaderIn('region', region)) {
            markContent(region, 'region', desiredParts)
            placed.add('region')
          }
          if (placeHeaderBefore('foot', footTargets[0])) {
            for (const el of footTargets) mark(el, 'foot', desiredParts)
            placed.add('foot')
          }
          for (const el of document.querySelectorAll('[' + PART_ATTR + ']')) {
            if (!desiredParts.has(el)) el.removeAttribute(PART_ATTR)
          }

          // 工作区展开时，把折叠箭头并进宿主自己的「工作区」标题行，避免出现两个「工作区」；
          // 宿主标题行找不到就别隐藏独立条（否则用户没有入口可点）。
          const inlinePlaced = placeInlineToggle(region)
          const nextInline = inlinePlaced ? '1' : '0'
          if (root.getAttribute('data-dsh-tp-inline') !== nextInline) root.setAttribute('data-dsh-tp-inline', nextInline)

          for (const header of document.querySelectorAll('.' + HEADER_CLASS)) {
            if (!placed.has(header.dataset.dshTpKey)) header.remove()
          }

          // 窄条（<96px）时不折叠、不显示折叠条
          if (shell) {
            ensureResizeObserver(shell)
            const nextNarrow = shell.clientWidth > 0 && shell.clientWidth < NARROW_PX
            if (nextNarrow !== narrow) {
              narrow = nextNarrow
              paint()
            }
          }
          applyAria(narrow ? { panels: false, region: false, foot: false } : collapsed)
          paintPins()
          paintUnread()
          enforcePinnedOrder()
        } finally {
          if (observer && typeof observer.takeRecords === 'function') observer.takeRecords()
          syncing = false
        }
      }

      function schedule() {
        if (disposed || raf) return
        raf = (window.requestAnimationFrame || ((fn) => window.setTimeout(fn, 16)))(() => {
          raf = 0
          try {
            sync()
          } catch (error) {
            /* 保活：任何一次失败都不该影响侧栏 */
            console.warn('[dsh-sidebar-triptych]', error)
          }
        })
      }

      paint()
      observer = new MutationObserver(() => {
        if (!syncing) schedule()
      })
      bindMutationObserver(document.body || document.documentElement)
      schedule()
      // 捕获阶段：宿主的行点击（React 合成事件）是冒泡处理，先收这一手判断「打开会话」。
      document.addEventListener('click', onSessionClick, true)
      document.addEventListener('keydown', onSessionKeydown, true)
      const onVisibilityChange = () => {
        if (disposed || document.hidden) return
        // 冻结/挂起的页面即使 SSE 名义在线也可能错过事件：恢复可见时无条件补拉一次。
        pull()
        schedule()
      }
      document.addEventListener('visibilitychange', onVisibilityChange)
      // 首次状态（pull / SSE）回来前先不露出折叠条；网络挂起时也给个上限。
      const bootTimer = window.setTimeout(clearBootFlag, 1200)
      pull()
      openEvents()

      // 低频兜底：仅页面可见且侧栏可能脱离旧引用时补扫；正常运行由窄范围 MutationObserver + SSE 驱动
      const timer = window.setInterval(() => {
        if (disposed || document.hidden) return
        try {
          if (!observedDomTarget || !observedDomTarget.isConnected || observedDomTarget === document.body || observedDomTarget === document.documentElement) {
            bindMutationObserver(document.body || document.documentElement)
            sync()
          }
        } catch {
          /* noop */
        }
      }, 15000)
      // SSE 在线时不轮询；仅断线降级且页面可见时低频对账
      const pollTimer = window.setInterval(() => {
        if (disposed || eventsConnected || document.hidden) return
        pull()
      }, 60000)

      return () => {
        if (disposed) return
        disposed = true
        eventsConnected = false
        sortGeneration += 1
        lifetime.abort()
        if (unsubscribeRegistry) unsubscribeRegistry()
        unsubscribeRegistry = null
        registrySource = null
        try {
          if (observer) observer.disconnect()
          observedDomTarget = null
          if (ro) ro.disconnect()
          if (es) es.close()
          window.clearTimeout(bootTimer)
          if (retryTimer) window.clearTimeout(retryTimer)
          retryTimer = 0
          window.clearInterval(timer)
          window.clearInterval(pollTimer)
          if (raf) (window.cancelAnimationFrame || window.clearTimeout)(raf)
        } catch {
          /* noop */
        }
        for (const el of document.querySelectorAll('.' + HEADER_CLASS)) el.remove()
        for (const el of document.querySelectorAll('.dsh-tp-inline')) el.remove()
        for (const el of document.querySelectorAll('[' + REGION_TOGGLE_ATTR + ']')) {
          el.removeEventListener('click', onRegionHeaderClick)
          el.removeAttribute(REGION_TOGGLE_ATTR)
        }
        for (const el of document.querySelectorAll('.dsh-tp-pin, .dsh-tp-pinmark')) el.remove()
        for (const el of document.querySelectorAll('[data-dsh-tp-pinned]')) el.removeAttribute('data-dsh-tp-pinned')
        document.removeEventListener('click', onSessionClick, true)
        document.removeEventListener('keydown', onSessionKeydown, true)
        document.removeEventListener('visibilitychange', onVisibilityChange)
        for (const el of document.querySelectorAll('.dsh-tp-unread')) el.remove()
        for (const el of document.querySelectorAll('[data-dsh-tp-unread]')) el.removeAttribute('data-dsh-tp-unread')
        for (const el of document.querySelectorAll('[' + PART_ATTR + ']')) el.removeAttribute(PART_ATTR)
        for (const key of KEYS) root.removeAttribute('data-dsh-tp-' + key)
        root.removeAttribute('data-dsh-tp-narrow')
        root.removeAttribute('data-dsh-tp-inline')
        root.removeAttribute('data-dsh-tp-boot')
        root.removeAttribute('data-dsh-tp-mounted')
        const style = document.querySelector('style[data-plugin-css="' + CSS_ID + '"]')
        if (style) style.remove()
        window[GLOBAL_FLAG] = false
      }
    }

    const inject = []

    function apply(ctx) {
      try {
        if (ctx && typeof ctx.effect === 'function') {
          ctx.effect(() => start(ctx), 'dsh-sidebar-triptych: 三段折叠 + 工作区置顶 + 会话未读')
        } else {
          start(ctx)
        }
      } catch (error) {
        console.warn('[dsh-sidebar-triptych]', error)
      }
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
