// Test harness host: mounts the real plugin host half (lib/index.js) on a
// minimal node:http server and serves the fixtures under this directory.
//
// The only stubs are the Cordis services the plugin asks for:
//   - webServer.register()   (faithful: exact match, handler owns the response)
//   - ctx.effect()           (faithful: collects the returned disposer)
//   - ctx.get('connection')  (test double: rejects requests without the test cookie)
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const PLUGIN_ROOT = path.resolve(new URL('../..', import.meta.url).pathname)
const HERE = path.resolve(new URL('.', import.meta.url).pathname)

export const TEST_COOKIE = 'dsh-harness-auth'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
}

function hasTestCookie(req) {
  const raw = req.headers.cookie
  if (typeof raw !== 'string') return false
  return raw.split(';').some((part) => part.trim() === `${TEST_COOKIE}=1`)
}

/**
 * Start the harness.
 * @param {object} [options]
 * @param {boolean} [options.withConnection] mount the connection test double (default true).
 * @param {boolean} [options.trustAll] make the connection double admit every request.
 * @param {object} [options.seed] pre-write this JSON as the state file (old-format compatibility).
 * @param {string} [options.home] share a caller-owned state directory across Host instances.
 * @param {object|Function} [options.peer] Peer the 0.3-style route dispatch passes to the handler.
 * @param {object} [options.sessionStatus] native Host reading service (0.3) visible through ctx.get.
 * @param {'both'|'admit-only'} [options.connectionMode] which legacy/0.3 admission methods the double exposes.
 * @param {object} [options.admitPrincipal] principal the admit() double returns.
 * @param {number} [options.admitRejection] rejection status the admit() double returns instead of a Peer.
 * @param {number} [options.requestRejectionStatus] fixed legacy requestRejection() status, for precedence tests.
 */
export async function startHarness(options = {}) {
  const {
    withConnection = true, trustAll = false, seed, peer, sessionStatus,
    connectionMode = 'both', admitPrincipal = { kind: 'owner' }, admitRejection,
    admitUnconditional = false, requestRejectionStatus,
  } = options
  const ownsHome = options.home === undefined
  const home = ownsHome ? fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tp-home-')) : path.resolve(options.home)
  fs.mkdirSync(home, { recursive: true })
  process.env.DSH_HOME = home
  if (seed !== undefined) fs.writeFileSync(path.join(home, 'sidebar-triptych.json'), JSON.stringify(seed), { mode: 0o600 })

  // Fresh import per harness so module state (subscribers, cached state) is clean.
  const moduleUrl = new URL(`../../lib/index.js?h=${Date.now()}`, import.meta.url)
  const { apply } = await import(moduleUrl.href)

  const routes = []
  const disposers = []
  const effects = []
  const originRejection = (request) => {
    const headers = request.headers || {}
    const origin = headers.origin
    if (typeof origin !== 'string' || origin === '') return undefined
    try {
      return new URL(origin).host !== headers.host ? 403 : undefined
    } catch {
      return 403
    }
  }
  const ctx = {
    effect(execute, label) {
      const disposer = execute()
      if (typeof disposer === 'function') disposers.push({ label, disposer })
      effects.push(label)
      return disposer
    },
    get(name) {
      if (name === 'sessionStatus' && sessionStatus !== undefined) return sessionStatus
      if (name !== 'connection' || !withConnection) return undefined
      const connection = {
        admit(request) {
          if (admitRejection !== undefined) return { rejection: admitRejection }
          // Connection's admit() applies the Host/Origin fence before the credential.
          const fence = originRejection(request)
          if (fence !== undefined) return { rejection: fence }
          if (!admitUnconditional && !hasTestCookie(request)) return { rejection: 401 }
          return { peer: { id: 'harness-peer', principal: admitPrincipal } }
        },
      }
      if (connectionMode !== 'admit-only') {
        // 0.2.2-rc.4/rc.5: requestRejection() delegates to admit() and keeps the fence.
        connection.requestRejection = (request) => {
          if (requestRejectionStatus !== undefined) return requestRejectionStatus
          if (trustAll) return undefined
          const fence = originRejection(request)
          if (fence !== undefined) return fence
          return hasTestCookie(request) ? undefined : 401
        }
      }
      return connection
    },
    webServer: {
      register(route) {
        if (routes.some((r) => r.kind === route.kind && r.path === route.path)) {
          throw new Error(`duplicate route ${route.kind} ${route.path}`)
        }
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
  }

  apply(ctx)

  const peerFor = typeof peer === 'function' ? peer : () => peer
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://harness.invalid')
    for (const route of routes) {
      if (route.kind === 'exact' && url.pathname === route.path) {
        Promise.resolve(route.handler(req, res, peerFor(req))).catch((error) => {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
          res.end(String(error && error.message))
        })
        return
      }
    }
    const file = url.pathname === '/' ? '/page.html' : url.pathname
    const mapped = file === '/client.js'
      ? path.join(PLUGIN_ROOT, 'lib/client.js')
      : path.join(HERE, path.basename(file))
    if (!fs.existsSync(mapped)) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(mapped)] || 'application/octet-stream',
      'cache-control': 'no-store',
      ...(file.endsWith('.html') ? { 'set-cookie': `${TEST_COOKIE}=1; Path=/; HttpOnly; SameSite=Lax` } : {}),
    })
    res.end(fs.readFileSync(mapped))
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`

  return {
    origin,
    home,
    statePath: path.join(home, 'sidebar-triptych.json'),
    effects,
    routes: () => routes.map((r) => `${r.kind} ${r.path}`),
    /** Run every recorded disposer, the way a fiber unload would. */
    async dispose() {
      for (const entry of disposers.splice(0).reverse()) {
        try { entry.disposer() } catch { /* ignore */ }
      }
    },
    async close() {
      await this.dispose()
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
      if (ownsHome) fs.rmSync(home, { recursive: true, force: true })
    },
  }
}

/** Resolve a fixture path inside this directory. */
export function fixture(name) {
  return path.join(HERE, name)
}

export { createRequire, PLUGIN_ROOT }
