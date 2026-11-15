/**
 * dsh-sidebar-triptych — host half.
 *
 * 职责只有一件事：把「三段折叠状态 + 工作区置顶列表」存成 Host 侧的一份状态，
 * 并让所有连上来的浏览器保持同一份值（跨设备同步）。
 *
 *   GET  /plugins/dsh-sidebar-triptych/state   读取当前状态
 *   POST /plugins/dsh-sidebar-triptych/state   写入（body 可含 collapsed / pin / unpin）
 *   GET  /plugins/dsh-sidebar-triptych/events  SSE：状态变化实时推送
 *
 * 状态文件：$DSH_HOME/sidebar-triptych.json（默认 ~/.dsh/sidebar-triptych.json）
 *
 * 语义：
 *   collapsed[key] === true   该区折叠（默认 panels 折叠、foot 折叠、region 展开）
 *   pinned: [{ id, before }]  置顶工作区，最近置顶的在前；before 是置顶前紧跟其后的
 *                             未置顶工作区 id（null = 原本在末尾），取消置顶时用来还原位置
 *
 * 鉴权：装配里有 connection 服务时交给它（Host/Origin fence + 浏览器 cookie 认证）；
 * 没有（headless / 嵌入式）时退回本地同源检查——那种装配没有浏览器页面，也就没有 cookie。
 *
 * 这里不碰会话、不读项目文件、不联网；只读写一个小 JSON。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-sidebar-triptych'
export const inject = ['webServer']

const PREFIX = '/plugins/dsh-sidebar-triptych'
const KEYS = ['panels', 'region', 'foot']
const DEFAULT_COLLAPSED = { panels: true, region: false, foot: true }
const MAX_BODY = 8 * 1024
const HEARTBEAT_MS = 25_000
// 置顶列表上限 / 单个工作区 id 上限：状态文件与 POST body 都不该被无限撑大。
const MAX_PINS = 200
const MAX_ID = 200

function stateFile() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  return path.join(home, 'sidebar-triptych.json')
}

/** 完整状态：默认值 + 覆盖。用于读盘（磁盘内容可能缺键）。 */
function normalizeCollapsed(input) {
  const out = { ...DEFAULT_COLLAPSED }
  if (input && typeof input === 'object') {
    for (const key of KEYS) {
      const value = input[key]
      if (typeof value === 'boolean') out[key] = value
    }
  }
  return out
}

/**
 * 只把 body 里显式给出的键合进现有状态，没给的保持原值。
 * 这样两台设备同时改不同的段时，后写者不会把前者的改动按默认值冲掉。
 */
function mergeCollapsed(base, input) {
  const out = { ...base }
  if (input && typeof input === 'object') {
    for (const key of KEYS) {
      const value = input[key]
      if (typeof value === 'boolean') out[key] = value
    }
  }
  return out
}

/**
 * 置顶项归一化：读盘 / 读请求共用。
 * 兼容字符串数组；非法 id、超长 id、重复 id 直接丢弃，上限 MAX_PINS。
 * before 只在「非空、不等于自身、长度合法」时保留，否则当 null（末尾）。
 */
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

/** 单条置顶/取消置顶操作；非法返回 null（调用方回 400）。 */
function readPinOperation(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (typeof value.id !== 'string') return null
  const id = value.id.trim()
  if (id === '' || id.length > MAX_ID) return null
  if (field === 'unpin') return { id }
  const rawBefore = value.before
  if (rawBefore !== undefined && rawBefore !== null && typeof rawBefore !== 'string') return null
  let before = null
  if (typeof rawBefore === 'string') {
    const trimmed = rawBefore.trim()
    if (trimmed !== '' && trimmed !== id && trimmed.length <= MAX_ID) before = trimmed
  }
  return { id, before }
}

function readState() {
  try {
    const raw = fs.readFileSync(stateFile(), 'utf8')
    const parsed = JSON.parse(raw)
    return {
      collapsed: normalizeCollapsed(parsed && parsed.collapsed),
      pinned: normalizePins(parsed && parsed.pinned),
      rev: Number.isFinite(parsed && parsed.rev) ? Math.trunc(parsed.rev) : 0,
      updatedAt: typeof (parsed && parsed.updatedAt) === 'string' ? parsed.updatedAt : new Date().toISOString(),
    }
  } catch {
    return { collapsed: { ...DEFAULT_COLLAPSED }, pinned: [], rev: 0, updatedAt: new Date().toISOString() }
  }
}

/** 原子写：先写临时文件再 rename，避免半截 JSON。失败只告警，不打断 UI。 */
function writeState(state) {
  const file = stateFile()
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, file)
    return true
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    console.warn('[dsh-sidebar-triptych] state write failed:', error && error.message ? error.message : error)
    return false
  }
}

function sameOrigin(req) {
  const origin = req.headers && req.headers.origin
  if (typeof origin !== 'string' || origin === '') return false
  const host = req.headers && req.headers.host
  if (typeof host !== 'string' || host === '') return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/**
 * 请求闸门：返回 401 / 403 表示拒绝，undefined 表示放行。
 * connection 存在时由宿主统一裁决（它同时做 Host/Origin fence 与 cookie 认证）；
 * 否则退回严格同源检查（无 Origin 头也不放行）。
 */
function requestRejection(ctx, req) {
  const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
  if (connection && typeof connection.requestRejection === 'function') {
    return connection.requestRejection({ headers: req.headers })
  }
  return sameOrigin(req) ? undefined : 403
}

function sendJson(res, status, value, headOnly = false) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(headOnly ? undefined : body)
}

/**
 * 读请求体，超过 MAX_BODY 就拒绝。
 * 注意：这里**不能** destroy 请求——销毁 socket 会把随后要写的 413 一起杀掉。
 * 调用方负责在响应后丢弃剩余请求体。
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    let settled = false
    const chunks = []
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY) {
        settled = true
        req.pause()
        reject(new Error('body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
  })
}

export function apply(ctx) {
  /** @type {Set<import('node:http').ServerResponse>} */
  const subscribers = new Set()
  let state = readState()

  const broadcast = () => {
    const payload = `event: state\ndata: ${JSON.stringify(state)}\n\n`
    for (const res of subscribers) {
      try {
        if (res.writableEnded || res.destroyed) {
          subscribers.delete(res)
          continue
        }
        res.write(payload)
      } catch {
        subscribers.delete(res)
        try { res.end() } catch { /* ignore */ }
      }
    }
  }

  const reject = (res, status) => {
    if (status === 401) return sendJson(res, 401, { error: 'authentication required' })
    return sendJson(res, 403, { error: 'cross-origin rejected' })
  }

  const stateHandler = async (req, res) => {
    const rejection = requestRejection(ctx, req)
    if (rejection !== undefined) return reject(res, rejection)
    if (req.method === 'GET' || req.method === 'HEAD') {
      return sendJson(res, 200, state, req.method === 'HEAD')
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'GET, HEAD, POST', 'content-type': 'text/plain; charset=utf-8' })
      res.end('method not allowed')
      return
    }
    let body
    try {
      body = await readBody(req)
    } catch (error) {
      // 先让 413 走出去，再丢弃剩余请求体；connection: close 保证不会把残余字节
      // 当成下一个请求解析。
      res.setHeader('connection', 'close')
      req.resume()
      return sendJson(res, 413, { error: error && error.message ? error.message : 'bad body' })
    }
    let parsed
    try {
      parsed = body === '' ? {} : JSON.parse(body)
    } catch {
      return sendJson(res, 400, { error: 'invalid json' })
    }
    let pin
    if (parsed && parsed.pin !== undefined) {
      pin = readPinOperation(parsed.pin, 'pin')
      if (!pin) return sendJson(res, 400, { error: 'invalid pin' })
    }
    let unpin
    if (parsed && parsed.unpin !== undefined) {
      unpin = readPinOperation(parsed.unpin, 'unpin')
      if (!unpin) return sendJson(res, 400, { error: 'invalid unpin' })
    }
    const collapsed = mergeCollapsed(state.collapsed, parsed && parsed.collapsed)
    // 置顶：最近置顶的排最前；取消置顶只从列表里摘掉，不改 before 锚点。
    let pinned = state.pinned
    if (pin) pinned = [{ ...pin }, ...pinned.filter((entry) => entry.id !== pin.id)]
    if (unpin) pinned = pinned.filter((entry) => entry.id !== unpin.id)
    const next = { collapsed, pinned, rev: state.rev + 1, updatedAt: new Date().toISOString() }
    // 落盘失败时不推进 rev：进程重启后磁盘上的旧 rev 必须仍然 >= 客户端已知值，
    // 否则客户端会用 `rev < localRev` 把服务器状态永久丢掉。
    state = writeState(next) ? next : { ...next, rev: state.rev }
    broadcast()
    return sendJson(res, 200, state)
  }

  const eventsHandler = (req, res) => {
    const rejection = requestRejection(ctx, req)
    if (rejection !== undefined) {
      res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end(rejection === 401 ? 'authentication required\n' : 'cross-origin rejected\n')
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
    res.write(`retry: 3000\n\n`)
    res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`)
    subscribers.add(res)

    const heartbeat = setInterval(() => {
      try {
        if (res.writableEnded || res.destroyed) throw new Error('closed')
        res.write(`: ping\n\n`)
      } catch {
        clearInterval(heartbeat)
        subscribers.delete(res)
      }
    }, HEARTBEAT_MS)
    if (typeof heartbeat.unref === 'function') heartbeat.unref()

    const cleanup = () => {
      clearInterval(heartbeat)
      subscribers.delete(res)
    }
    req.on('close', cleanup)
    req.on('error', cleanup)
    res.on('close', cleanup)
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: `${PREFIX}/state`, handler: stateHandler }),
    'dsh-sidebar-triptych: state route',
  )
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: `${PREFIX}/events`, handler: eventsHandler }),
    'dsh-sidebar-triptych: events route',
  )
  ctx.effect(() => () => {
    for (const res of subscribers) {
      try { res.end() } catch { /* ignore */ }
    }
    subscribers.clear()
  }, 'dsh-sidebar-triptych: close subscribers')
}
