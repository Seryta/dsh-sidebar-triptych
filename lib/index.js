/**
 * dsh-sidebar-triptych — host half.
 *
 * 职责只有一件事：把「三段折叠状态 + 工作区置顶列表」存成 Host 侧的一份状态，
 * 并让所有连上来的浏览器保持同一份值（跨设备同步）。
 *
 *   GET  /plugins/dsh-sidebar-triptych/state   读取当前状态
 *   POST /plugins/dsh-sidebar-triptych/state   写入（body 可含 collapsed / pin / unpin / restored / unread / read）
 *   GET  /plugins/dsh-sidebar-triptych/events  SSE：状态变化实时推送
 *
 * 状态文件：$DSH_HOME/sidebar-triptych.json（默认 ~/.dsh/sidebar-triptych.json）
 *
 * 语义：
 *   collapsed[key] === true   该区折叠（默认 panels 折叠、foot 折叠、region 展开）
 *   pinned: [{ id, before }]  置顶工作区，最近置顶的在前；before 是置顶前紧跟其后的
 *                             未置顶工作区 id（null = 原本在末尾），取消置顶时用来还原位置
 *   restoring: [{ id, before, token }]  已取消但尚未确认排序还原的任务；ack 必须匹配 token
 *   unread: [id]              0.2 的手动未读列表；0.3 的显示与标记交给宿主
 *                             sessionStatus，插件不迁移、不改写这份旧数据
 *
 * 状态在同机本地文件系统上通过唯一票据串行读改写；写失败返回 503，不发布未提交状态。
 *
 * 鉴权：装配里有 connection 服务时交给它（Host/Origin fence + 浏览器 cookie 认证）；
 * 没有（headless / 嵌入式）时退回本地同源检查——那种装配没有浏览器页面，也就没有 cookie。
 *
 * 这里不碰会话、不读项目文件、不联网；只读写一个小 JSON。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const name = 'dsh-sidebar-triptych'
export const inject = ['webServer']

const PREFIX = '/plugins/dsh-sidebar-triptych'
const KEYS = ['panels', 'region', 'foot']
const DEFAULT_COLLAPSED = { panels: true, region: false, foot: true }
const MAX_BODY = 8 * 1024
const HEARTBEAT_MS = 25_000
// 置顶列表 / 待还原任务 / 未读会话 / 单个 id 上限：状态文件与 POST body 都不该被无限撑大。
const MAX_PINS = 200
const MAX_RESTORING = 200
const MAX_UNREAD = 200
const MAX_ID = 200
const POLL_MS = 250
const LOCK_WAIT_MS = 2000
const TICKET_NAME = /^([1-9]\d*)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json(\.candidate)?$/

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
 * 兼容字符串数组；非法 id、超长 id、重复 id 直接丢弃。
 * 历史超限列表必须完整保留，容量限制只在新增操作时执行。
 * before 只在「非空、不等于自身、长度合法」时保留，否则当 null（末尾）。
 */
function normalizePins(input) {
  const out = []
  const seen = new Set()
  if (!Array.isArray(input)) return out
  for (const entry of input) {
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

/** A restoration is an unpin's durable intent until its exact token is acknowledged. */
function normalizeRestoring(input) {
  if (!Array.isArray(input)) return []
  const out = []
  const seen = new Set()
  for (const entry of input) {
    const pin = normalizePins([entry])[0]
    if (!pin || seen.has(pin.id) || typeof entry.token !== 'string') continue
    const token = entry.token.trim()
    if (token === '' || token.length > MAX_ID) continue
    seen.add(pin.id)
    out.push({ ...pin, token })
  }
  return out
}

function readRestored(value) {
  const operation = readPinOperation(value, 'unpin')
  if (!operation || typeof value.token !== 'string') return null
  const token = value.token.trim()
  if (token === '' || token.length > MAX_ID) return null
  return { ...operation, token }
}

/**
 * 未读集合归一化：读盘 / 读请求共用。
 * 接受字符串数组（现状）与 { id } 对象（兼容写法），非法 / 超长 / 重复 id 丢弃。
 * 历史超限集合完整保留，容量限制只在新增标记时执行。
 */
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

/** 单条未读标记 / 清除操作；非法返回 null（调用方回 400）。 */
function readUnreadOperation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (typeof value.id !== 'string') return null
  const id = value.id.trim()
  if (id === '' || id.length > MAX_ID) return null
  return { id }
}

function unavailable(message) {
  return Object.assign(new Error(message), { status: 503 })
}

/** Missing files reuse one apply-local default; malformed/unreadable files fail closed. */
function readState(file, missing) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return missing
    throw error
  }
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw unavailable('invalid state document')
  return {
    collapsed: normalizeCollapsed(parsed.collapsed),
    pinned: normalizePins(parsed.pinned),
    restoring: normalizeRestoring(parsed.restoring),
    unread: normalizeUnread(parsed.unread),
    rev: Number.isSafeInteger(parsed.rev) && parsed.rev >= 0 ? parsed.rev : 0,
    // A stable fallback prevents an old document from changing on every poll.
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '1970-01-01T00:00:00.000Z',
  }
}

function removeFile(file) {
  try { fs.unlinkSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

/** Create a complete, private candidate before atomically publishing it. */
function atomicJson(file, candidate, value, durable = false) {
  let fd
  try {
    fd = fs.openSync(candidate, 'wx', 0o600)
    fs.fchmodSync(fd, 0o600)
    fs.writeFileSync(fd, JSON.stringify(value, null, 2))
    if (durable) fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(candidate, file)
  } finally {
    try { if (fd !== undefined) fs.closeSync(fd) } finally { removeFile(candidate) }
  }
}

function ownerAlive(pid) {
  if (pid === process.pid) return true
  try { process.kill(pid, 0); return true } catch (error) {
    if (error.code === 'ESRCH') return false
    if (error.code === 'EPERM') return true
    throw error
  }
}

/**
 * Local-filesystem Lamport bakery tickets. Each path belongs to one pid/token
 * forever: reclaimers can delete a dead ticket concurrently without deleting a
 * later owner's ticket (unlike a reusable canonical .lock path).
 * Publication order is choosing=true -> assigned number -> wait by (number,token).
 * A late registrant sees our assigned number; an earlier registrant is visible
 * as choosing or numbered before our wait scan. Live owners are never evicted.
 */
function scanTickets(file, directory) {
  const out = []
  for (const name of fs.readdirSync(directory)) {
    const match = TICKET_NAME.exec(name)
    if (!match) throw unavailable('invalid ticket filename')
    const pid = Number(match[1])
    const token = match[2]
    if (!Number.isSafeInteger(pid)) throw unavailable('invalid ticket pid')
    const ticketFile = path.join(directory, name)
    if (match[3]) {
      if (!ownerAlive(pid)) removeFile(ticketFile)
      continue
    }
    let raw
    try { raw = fs.readFileSync(ticketFile, 'utf8') } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    const ticket = JSON.parse(raw)
    if (!ticket || ticket.pid !== pid || ticket.token !== token
      || typeof ticket.choosing !== 'boolean' || !Number.isSafeInteger(ticket.number)
      || (ticket.choosing ? ticket.number !== 0 : ticket.number < 1)) {
      throw unavailable('invalid ticket record')
    }
    if (!ownerAlive(pid)) {
      // These token-specific paths are never reused by a subsequent owner.
      removeFile(ticketFile)
      removeFile(ticketFile + '.candidate')
      removeFile(`${file}.${pid}.${token}.tmp`)
      continue
    }
    out.push(ticket)
  }
  return out
}

async function withStateLock(file, disposed, update) {
  const directory = file + '.tickets'
  const token = randomUUID()
  const ticketFile = path.join(directory, `${process.pid}.${token}.json`)
  const candidate = ticketFile + '.candidate'
  const deadline = Date.now() + LOCK_WAIT_MS
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    fs.chmodSync(directory, 0o700)
    const owner = { pid: process.pid, token, choosing: true, number: 0 }
    atomicJson(ticketFile, candidate, owner)
    const maximum = scanTickets(file, directory).reduce((max, ticket) => Math.max(max, ticket.number), 0)
    if (maximum >= Number.MAX_SAFE_INTEGER) throw unavailable('ticket number exhausted')
    owner.number = maximum + 1
    owner.choosing = false
    atomicJson(ticketFile, candidate, owner)
    for (;;) {
      if (disposed()) throw unavailable('plugin disposed')
      if (Date.now() >= deadline) throw unavailable('state lock timeout')
      const blocked = scanTickets(file, directory).some(ticket => ticket.token !== token && (
        ticket.choosing || ticket.number < owner.number || (ticket.number === owner.number && ticket.token < token)
      ))
      if (!blocked) return update(token)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  } finally {
    try { removeFile(candidate) } finally { removeFile(ticketFile) }
  }
}

/** Capacity rejection returns before any field, timestamp or revision is committed. */
function nextState(base, input) {
  const { collapsed: patch, pin, unpin, restored, unread: unreadOp, read: readOp } = input
  let pinned = base.pinned
  let restoring = base.restoring
  let unread = base.unread
  if (pin) {
    if (!pinned.some(entry => entry.id === pin.id) && pinned.length >= MAX_PINS) {
      throw Object.assign(new Error('pin limit reached'), { status: 409 })
    }
    pinned = [{ ...pin }, ...pinned.filter(entry => entry.id !== pin.id)]
    restoring = restoring.filter(entry => entry.id !== pin.id)
  }
  if (unpin) {
    const entry = pinned.find(item => item.id === unpin.id)
    if (entry) {
      const otherTasks = restoring.filter(item => item.id !== unpin.id)
      if (otherTasks.length >= MAX_RESTORING) {
        throw Object.assign(new Error('restoration limit reached'), { status: 409 })
      }
      pinned = pinned.filter(item => item.id !== unpin.id)
      restoring = [...otherTasks, { ...entry, token: randomUUID() }]
    }
  }
  if (restored) restoring = restoring.filter(entry => entry.id !== restored.id || entry.token !== restored.token)
  if (unreadOp && !unread.includes(unreadOp.id)) {
    if (unread.length >= MAX_UNREAD) {
      throw Object.assign(new Error('unread limit reached'), { status: 409 })
    }
    unread = [...unread, unreadOp.id]
  }
  if (readOp) unread = unread.filter(id => id !== readOp.id)
  if (base.rev >= Number.MAX_SAFE_INTEGER) throw unavailable('state revision exhausted')
  return {
    collapsed: mergeCollapsed(base.collapsed, patch), pinned, restoring, unread,
    rev: base.rev + 1, updatedAt: new Date().toISOString(),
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
 * 请求闸门：返回 401 / 403 / 503 表示拒绝，undefined 表示放行。
 *
 * 0.3 的 named route 由宿主在派发前完成 Host/Origin fence 与凭据认证，并把
 * 已认证的 Peer 作为第三个参数交给 handler；这里仍要自己确认 principal 是
 * owner，未来出现非 owner 的 Peer（例如 viewer）时不能读写本机偏好。
 *
 * 0.2 的 named route 不代做认证，也没有 Peer 参数，继续走
 * connection.requestRejection()。0.2.2-rc.5 的 requestRejection() 内部就是
 * admit(request)，同样包含 Host/Origin fence；保留旧入口只是维持 0.2 的单一
 * 裁决点，不改变它的校验语义。
 *
 * 没有 connection 的 headless 装配退回严格同源检查（无 Origin 头也不放行）。
 */
function ownerAdmission(admission) {
  return admission && !('rejection' in admission)
    && admission.peer && admission.peer.principal && admission.peer.principal.kind === 'owner'
}

function requestRejection(ctx, req, peer) {
  if (peer) return peer.principal && peer.principal.kind === 'owner' ? undefined : 403
  const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
  if (connection && typeof connection.requestRejection === 'function') {
    return connection.requestRejection({ headers: req.headers })
  }
  if (connection && typeof connection.admit === 'function') {
    const admitted = connection.admit({
      headers: req?.headers ?? {},
      method: req?.method,
      url: req?.url,
      socket: req?.socket,
    })
    if (admitted && 'rejection' in admitted) return admitted.rejection
    return ownerAdmission(admitted) ? undefined : 403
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
  const heartbeats = new Map()
  // Capture the path once: another profile/fixture changing env cannot redirect us.
  const file = path.resolve(stateFile())
  const missing = { collapsed: { ...DEFAULT_COLLAPSED }, pinned: [], restoring: [], unread: [], rev: 0, updatedAt: new Date().toISOString() }
  let state = missing
  let disposed = false
  let lastReadError = ''
  const readWarning = error => {
    const message = String(error?.message || error)
    if (message !== lastReadError) console.warn('[dsh-sidebar-triptych] state read failed:', message)
    lastReadError = message
  }
  try { state = readState(file, missing) } catch (error) { readWarning(error) }

  const broadcast = () => {
    if (disposed) return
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

  const refresh = () => {
    const latest = readState(file, missing)
    lastReadError = ''
    if (JSON.stringify(latest) !== JSON.stringify(state)) {
      state = latest
      broadcast()
    }
  }

  const reject = (res, status) => {
    if (status === 401) return sendJson(res, 401, { error: 'authentication required' })
    return sendJson(res, 403, { error: 'cross-origin rejected' })
  }

  const stateHandler = async (req, res, peer) => {
    const rejection = requestRejection(ctx, req, peer)
    if (rejection !== undefined) return reject(res, rejection)
    if (req.method === 'GET' || req.method === 'HEAD') {
      try {
        refresh()
        return sendJson(res, 200, state, req.method === 'HEAD')
      } catch (error) {
        readWarning(error)
        return sendJson(res, 503, { error: 'state unavailable' }, req.method === 'HEAD')
      }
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
    let restored
    if (parsed && parsed.restored !== undefined) {
      restored = readRestored(parsed.restored)
      if (!restored) return sendJson(res, 400, { error: 'invalid restored acknowledgement' })
    }
    let unread
    if (parsed && parsed.unread !== undefined) {
      unread = readUnreadOperation(parsed.unread)
      if (!unread) return sendJson(res, 400, { error: 'invalid unread marker' })
    }
    let read
    if (parsed && parsed.read !== undefined) {
      read = readUnreadOperation(parsed.read)
      if (!read) return sendJson(res, 400, { error: 'invalid read marker' })
    }
    try {
      const next = await withStateLock(file, () => disposed, token => {
        const base = readState(file, missing)
        const candidate = nextState(base, { collapsed: parsed && parsed.collapsed, pin, unpin, restored, unread, read })
        atomicJson(file, `${file}.${process.pid}.${token}.tmp`, candidate, true)
        return candidate
      })
      // Only the successfully renamed document becomes visible to GET and SSE.
      state = next
      lastReadError = ''
      broadcast()
      return sendJson(res, 200, state)
    } catch (error) {
      const status = error.status === 409 ? 409 : 503
      if (status === 503) console.warn('[dsh-sidebar-triptych] state update failed:', error?.message || error)
      return sendJson(res, status, { error: error?.message || 'state unavailable' })
    }
  }

  const eventsHandler = (req, res, peer) => {
    const rejection = requestRejection(ctx, req, peer)
    if (rejection !== undefined) {
      res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end(rejection === 401 ? 'authentication required\n' : 'cross-origin rejected\n')
      return
    }
    try {
      refresh()
    } catch (error) {
      readWarning(error)
      return sendJson(res, 503, { error: 'state unavailable' })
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
    heartbeats.set(res, heartbeat)

    const cleanup = () => {
      clearInterval(heartbeat)
      heartbeats.delete(res)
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
  ctx.effect(() => {
    const poll = setInterval(() => {
      if (disposed) return
      try { refresh() } catch (error) { readWarning(error) }
    }, POLL_MS)
    if (typeof poll.unref === 'function') poll.unref()
    return () => {
      disposed = true
      clearInterval(poll)
      for (const heartbeat of heartbeats.values()) clearInterval(heartbeat)
      heartbeats.clear()
      for (const res of subscribers) {
        try { res.end() } catch { /* ignore */ }
      }
      subscribers.clear()
    }
  }, 'dsh-sidebar-triptych: follow state and close subscribers')
}
