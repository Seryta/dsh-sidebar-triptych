// Minimal headless-chromium driver over CDP (no Playwright dependency).
// Always paired: `close()` kills the browser, removes the profile and reports
// anything the process tree left behind.
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForDevtools(stderrReader, timeoutMs) {
  const started = Date.now()
  let buffer = ''
  while (Date.now() - started < timeoutMs) {
    const chunk = stderrReader()
    if (chunk) buffer += chunk
    const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer)
    if (match) return match[1]
    await sleep(100)
  }
  throw new Error('chromium did not report a DevTools endpoint')
}

/**
 * Launch one headless chromium and return a tiny CDP facade.
 * @param {object} [options]
 * @param {number} [options.width]
 * @param {number} [options.height]
 */
export async function launchChromium(options = {}) {
  const { width = 1200, height = 800 } = options
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tp-cr-'))
  let stderr = ''

  const child = spawn('chromium', [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--no-sandbox', '--disable-gpu',
    '--disable-dev-shm-usage', '--disable-extensions', '--hide-scrollbars',
    `--window-size=${width},${height}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  child.stderr.on('data', (chunk) => { stderr += chunk.toString() })

  const browserWs = await waitForDevtools(() => {
    const pending = stderr
    stderr = ''
    return pending
  }, 20_000)
  const port = Number(new URL(browserWs).port)

  let ws = null
  let seq = 0
  const pending = new Map()

  const connect = async (url) => {
    ws = new WebSocket(url)
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data)
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message)
        pending.delete(message.id)
      }
    }
  }

  const cmd = (method, params = {}) => new Promise((resolve) => {
    const id = ++seq
    pending.set(id, resolve)
    ws.send(JSON.stringify({ id, method, params }))
  })

  await connect(browserWs)

  const page = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' })).json()
  ws.close()
  await connect(page.webSocketDebuggerUrl)
  await cmd('Runtime.enable')
  await cmd('Page.enable')

  return {
    async goto(url) {
      await cmd('Page.navigate', { url })
      for (let i = 0; i < 60; i++) {
        const ready = await this.evaluate('document.readyState')
        if (ready === 'complete') return
        await sleep(100)
      }
      throw new Error('navigation did not complete: ' + url)
    },
    async waitFor(expression, timeoutMs = 8000) {
      const started = Date.now()
      while (Date.now() - started < timeoutMs) {
        if (await this.evaluate(`(() => { try { return !!(${expression}) } catch { return false } })()`)) return true
        await sleep(100)
      }
      return false
    },
    async evaluate(expression, awaitPromise = false) {
      const response = await cmd('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true })
      const result = response.result || {}
      if (result.exceptionDetails) {
        throw new Error('page exception: ' + JSON.stringify(result.exceptionDetails.exception?.description || result.exceptionDetails.text))
      }
      return result.result ? result.result.value : undefined
    },
    /** Capture the current viewport as a PNG buffer (visual review / debugging). */
    async screenshot() {
      const response = await cmd('Page.captureScreenshot', { format: 'png' })
      return Buffer.from(response.result.data, 'base64')
    },
    async close() {
      try { ws && ws.close() } catch { /* ignore */ }
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      await sleep(300)
      fs.rmSync(profile, { recursive: true, force: true })
      let leftover = 0
      try {
        leftover = Number(execFileSync('pgrep', ['-fc', profile], { encoding: 'utf8' }).trim() || 0)
      } catch {
        leftover = 0 // pgrep exits 1 when nothing matches
      }
      return { profile, leftover }
    },
  }
}
