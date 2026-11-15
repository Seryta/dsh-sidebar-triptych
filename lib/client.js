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
    const MAX_PINS = 200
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
        if (out.length >= MAX_PINS) break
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

    function start(ctx) {
      if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}
      if (!window.__ModuleLoader__ || window[GLOBAL_FLAG]) return () => {}
      window[GLOBAL_FLAG] = true

      injectCss()

      const root = document.documentElement
      let collapsed = readLocalState()
      let pinned = readLocalPins()
      let rev = -1
      // 只有拿到过一次 Host 状态（pull / SSE / POST 回包）才允许按置顶列表强制排序，
      // 否则本地种子过期会把宿主的顺序改错。
      let synced = false
      let lastEnforceAt = 0
      let reorderWarned = false
      let narrow = false
      let disposed = false
      let es = null
      let raf = 0
      let ro = null
      let observedShell = null
      let booting = true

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

      function clearBootFlag() {
        if (!booting) return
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
        const effective = narrow ? { panels: false, region: false, foot: false } : collapsed
        for (const key of KEYS) root.setAttribute('data-dsh-tp-' + key, effective[key] ? '1' : '0')
        root.setAttribute('data-dsh-tp-narrow', narrow ? '1' : '0')
        applyAria(effective)
        paintPins()
        persistLocal()
      }

      function applyServer(state) {
        if (!state || typeof state !== 'object') return
        if (typeof state.rev === 'number') {
          if (state.rev < rev) return
          rev = state.rev
        }
        const next = { ...collapsed }
        for (const key of KEYS) {
          const value = state.collapsed && state.collapsed[key]
          if (typeof value === 'boolean') next[key] = value
        }
        collapsed = next
        // 旧版 Host（还没有 pinned 字段）不该把本地置顶清空；见到数组才认。
        if (Array.isArray(state.pinned)) {
          pinned = normalizePins(state.pinned)
          persistLocalPins()
        }
        synced = true
        clearBootFlag()
        paint()
      }

      async function pull() {
        try {
          const res = await fetch(API + '/state', { credentials: 'same-origin', cache: 'no-store' })
          if (res.ok) applyServer(await res.json())
        } catch {
          /* 离线：保持本地默认 */
        } finally {
          clearBootFlag()
        }
      }

      /** POST 一小段状态；回包就是完整状态，直接套上。 */
      async function postState(body) {
        try {
          const res = await fetch(API + '/state', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          if (res.ok) applyServer(await res.json())
        } catch {
          /* 网络失败：本地先乐观生效，下一次 pull/SSE 会收敛 */
        }
      }

      /** 只把改动的那一段发上去，别用本地整份状态覆盖别人刚改的段。 */
      function push(patch) {
        return postState({ collapsed: patch })
      }

      function toggle(key) {
        if (disposed) return
        // 窄条下三段强制展开，点它没有任何可见效果；别悄悄改掉别的设备的偏好。
        if (narrow) return
        collapsed = { ...collapsed, [key]: !collapsed[key] }
        paint()
        schedule()
        push({ [key]: collapsed[key] })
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

      /**
       * 把工作区挪到 before 之前（before 为空 = 末尾）。
       * 锚点失效（工作区被删）时退回末尾，避免把点击变成一个静默失败。
       * 失败只告警一次：降级装配里每个同步周期都重试，别把 console 刷满。
       */
      function reorderWorkspace(id, before) {
        const workspaces = workspaceService()
        if (!workspaces || typeof workspaces.insertBefore !== 'function') {
          warnReorder('host workspaces service unavailable')
          return Promise.resolve()
        }
        const place = (anchor) => Promise.resolve(workspaces.insertBefore(id, anchor === null ? undefined : anchor))
        return place(before)
          .catch(() => (before ? place(null) : undefined))
          .catch((error) => {
            warnReorder(error)
          })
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

      /**
       * 切换置顶。
       * 置顶：记下「置顶前紧跟其后的第一个未置顶工作区」作为还原锚点，然后挪到列表最前。
       * 取消：按锚点放回去；锚点没了就排到末尾。
       */
      function togglePin(id) {
        if (disposed || narrow) return
        const order = findWorkspaceRows().map((entry) => entry.id)
        const index = pinned.findIndex((entry) => entry.id === id)
        if (index >= 0) {
          const entry = pinned[index]
          pinned = pinned.filter((item) => item.id !== id)
          persistLocalPins()
          paintPins()
          postState({ unpin: { id } })
          // 锚点本身也被置顶 / 已被删除时不能插到它前面（那会让未置顶的行混进置顶区），
          // 退回末尾；置顶区永远只在最前。
          const anchorPinned = entry.before !== null && pinned.some((item) => item.id === entry.before)
          reorderWorkspace(id, anchorPinned ? null : entry.before)
          return
        }
        const pinnedIds = new Set(pinned.map((entry) => entry.id))
        let before = null
        const at = order.indexOf(id)
        for (let i = at + 1; i < order.length; i++) {
          if (!pinnedIds.has(order[i])) {
            before = order[i]
            break
          }
        }
        pinned = [{ id, before }, ...pinned]
        persistLocalPins()
        paintPins()
        postState({ pin: { id, before } })
        const top = order.find((other) => other !== id)
        if (top && order[0] !== id) reorderWorkspace(id, top)
      }

      /**
       * 保证「置顶的都在最前、且按置顶列表顺序」这条不变量。
       * 只在拿到过 Host 状态后执行，并且 1.5 s 内最多一次，避免和宿主渲染互相追。
       */
      function enforcePinnedOrder() {
        if (!synced || narrow || pinned.length === 0 || disposed) return
        const rows = findWorkspaceRows()
        if (rows.length === 0) return
        const ids = rows.map((entry) => entry.id)
        const pinnedIds = new Set(pinned.map((entry) => entry.id))
        // 置顶区内部顺序以宿主注册表顺序为准：用户把两个置顶工作区互相拖动时，
        // 下次加载不会把它掰回「最近置顶」的顺序；这里只保证它们都在最前。
        const wanted = ids.filter((id) => pinnedIds.has(id))
        if (wanted.length === 0) return
        const head = ids.slice(0, wanted.length)
        if (head.length === wanted.length && head.every((id, index) => id === wanted[index])) return
        const now = Date.now()
        if (now - lastEnforceAt < 1500) return
        lastEnforceAt = now
        let anchor = ids.find((id) => !wanted.includes(id)) || null
        let chain = Promise.resolve()
        for (let i = wanted.length - 1; i >= 0; i--) {
          const id = wanted[i]
          const before = anchor
          chain = chain.then(() => reorderWorkspace(id, before))
          anchor = id
        }
      }

      function openEvents() {
        if (typeof EventSource !== 'function') return
        try {
          es = new EventSource(API + '/events', { withCredentials: true })
          es.addEventListener('state', (event) => {
            try {
              applyServer(JSON.parse(event.data))
            } catch {
              /* 坏包忽略 */
            }
          })
          es.onerror = () => {
            /* EventSource 自己会重连；这里只拉一次兜底 */
            pull()
          }
        } catch {
          es = null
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

      function mark(el, part) {
        if (!el) return
        if (el.getAttribute(PART_ATTR) !== part) el.setAttribute(PART_ATTR, part)
      }

      /**
       * 折叠条留在原地，容器的其余子节点才是被折叠的内容。
       * 只在容器的直接子节点上打标记：React 换掉子节点后，下一次 sync 会重标。
       */
      function markContent(container, part) {
        if (!container) return
        for (const child of Array.from(container.children)) {
          if (child.classList && child.classList.contains(HEADER_CLASS)) continue
          mark(child, part)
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

      function sync() {
        if (disposed) return
        const panels = findBySuffix('panelList')
        const region = findBySuffix('regionArea')
        const foot = findBySuffix('footArea')
        // 只在状态区内找 footerActions：主区组件（如 user-questions）也有同名后缀
        const footerActions = foot ? findBySuffixIn(foot, 'footerActions') : findBySuffix('footerActions')
        const settingsArea = findBySuffix('settingsArea')
        const shell = (region && region.parentElement) || (foot && foot.parentElement) || null

        // 标记跟着当前 DOM 全部重来：React 重渲染会换掉容器里的子节点，
        // 上一轮打在旧节点上的标记留着只会让新节点漏标。
        for (const el of document.querySelectorAll('[' + PART_ATTR + ']')) el.removeAttribute(PART_ATTR)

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

        const placed = new Set()
        if (placeHeaderIn('panels', panels)) {
          markContent(panels, 'panels')
          placed.add('panels')
        }
        if (placeHeaderIn('region', region)) {
          markContent(region, 'region')
          placed.add('region')
        }
        if (placeHeaderBefore('foot', footTargets[0])) {
          for (const el of footTargets) mark(el, 'foot')
          placed.add('foot')
        }

        // 工作区展开时，把折叠箭头并进宿主自己的「工作区」标题行，避免出现两个「工作区」；
        // 宿主标题行找不到就别隐藏独立条（否则用户没有入口可点）。
        const inlinePlaced = placeInlineToggle(region)
        root.setAttribute('data-dsh-tp-inline', inlinePlaced ? '1' : '0')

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
        enforcePinnedOrder()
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
      schedule()
      // 首次状态（pull / SSE）回来前先不露出折叠条；网络挂起时也给个上限。
      const bootTimer = window.setTimeout(clearBootFlag, 1200)
      pull()
      openEvents()

      const observer = new MutationObserver(() => schedule())
      observer.observe(document.body || document.documentElement, { childList: true, subtree: true })

      // 兜底：SSE 断线 / 重渲染漏补
      const timer = window.setInterval(() => {
        try {
          sync()
        } catch {
          /* noop */
        }
      }, 2000)
      const pollTimer = window.setInterval(() => { pull() }, 20000)

      return () => {
        disposed = true
        try {
          observer.disconnect()
          if (ro) ro.disconnect()
          if (es) es.close()
          window.clearTimeout(bootTimer)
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
          ctx.effect(() => start(ctx), 'dsh-sidebar-triptych: 三段折叠 + 工作区置顶')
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
