/**
 * Orca 内置浏览器专用的 MineDesign 伴生应用回环反向代理。
 *
 * 职责：
 * 1. 按需懒启动本地 MineDesign 伴生进程并透明反代（包含 SSE/WebSocket 升级、去掉 X-Frame-Options）；
 * 2. 在内存中对 `/app/<token>/` 外壳注入同源通信桥，使画板里的 `Send to chat` 直接回调 Worker；
 * 3. 提供 `/__orca/<bridgeToken>/events` SSE 通道，供 Worker 实时切换当前作品或同步主题语言；
 * 4. 提供 `/__orca/<bridgeToken>/open` 接口，接收 `bin/mdn-mcp.mjs` 的打开请求并触发分屏与切换。
 *
 * @module orca-minedesign/src/companion-proxy
 */

import { randomBytes } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import { createCompanion } from './companion.mjs'

const MAX_MESSAGE_BYTES = 512 * 1024
const MAX_OPEN_BYTES = 128 * 1024
const HEARTBEAT_MS = 25_000

/**
 * 修补 MineDesign 伴生应用的 `/app/<token>/` HTML：注入同源 `Send to chat` 与 SSE 热切换桥。
 * @param {string} html
 * @param {{ bridgeToken: string, initialTheme?: 'light' | 'dark', initialLocale?: string }} options
 * @returns {string}
 */
export function patchOrcaCompanionHtml(html, { bridgeToken, initialTheme, initialLocale }) {
  const initialContext = {}
  if (initialTheme === 'light' || initialTheme === 'dark') initialContext.theme = initialTheme
  if (typeof initialLocale === 'string' && initialLocale.trim() !== '') initialContext.locale = initialLocale

  const bridgeInjection = `client = createServiceClient({ app: null, apiBase: config2.api });
  const __orcaToken = ${JSON.stringify(bridgeToken)};
  let __orcaHostContext = ${JSON.stringify(initialContext)};
  app = {
    getHostContext() { return __orcaHostContext; },
    async sendMessage(payload) {
      try {
        const response = await fetch("/__orca/" + __orcaToken + "/send-message", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload || {})
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) {
          return { isError: true, error: (data && data.error) || { message: "HTTP " + response.status } };
        }
        return data || { isError: false };
      } catch (err) {
        return { isError: true, error: { message: err && err.message ? err.message : String(err) } };
      }
    },
    async openLink(payload) {
      if (payload && typeof payload.url === "string" && payload.url) {
        window.open(payload.url, "_blank", "noopener");
      }
      return { isError: false };
    },
    close() { return Promise.resolve(); }
  };
  if (__orcaHostContext && (__orcaHostContext.theme || __orcaHostContext.locale)) {
    applyContext(__orcaHostContext);
  }
  try {
    const __orcaSse = new EventSource("/__orca/" + __orcaToken + "/events");
    __orcaSse.addEventListener("host-context", (event) => {
      try {
        const ctx = JSON.parse(event.data);
        if (ctx && typeof ctx === "object") {
          __orcaHostContext = Object.assign({}, __orcaHostContext, ctx);
          applyContext(__orcaHostContext);
          applyLocale();
        }
      } catch {}
    });
    __orcaSse.addEventListener("open-doc", (event) => {
      try {
        const next = JSON.parse(event.data);
        if (!next || typeof next !== "object") return;
        if (next.id) {
          docs = docs.filter((d2) => d2.id !== next.id).concat(next);
          renderProjects();
          if (bridge) select(next.id).catch(fail);
        } else if (next.path) {
          if (bridge) select({ path: next.path, kind: next.kind || "design", title: next.title || next.path }).catch(fail);
        }
      } catch {}
    });
  } catch {}`

  return html
    .replace(/if\s*\(\s*window\.parent\s*!==\s*window\s*\)/g, 'if (false)')
    .replace(/\}\s*else\s*\$\(\s*["']send["']\s*\)\.disabled\s*=\s*true\s*;/g, '} else {}')
    .replace(/client\s*=\s*createServiceClient\(\{\s*app,\s*apiBase:\s*config2\.api\s*\}\);/g, bridgeInjection)
}

/**
 * 读取 JSON 请求体，超限或解析失败时返回错误码。
 * @param {http.IncomingMessage} req
 * @param {number} maxBytes
 */
function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let total = 0
    let done = false

    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        done = true
        const err = new Error('Payload too large')
        /** @type {any} */ (err).statusCode = 413
        reject(err)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (done) return
      done = true
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        resolve(raw === '' ? {} : JSON.parse(raw))
      } catch {
        const err = new Error('Invalid JSON body')
        /** @type {any} */ (err).statusCode = 400
        reject(err)
      }
    })

    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

/**
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} data
 */
function sendJson(res, statusCode, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8')
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

/**
 * 创建伴生应用与 Orca 回环反向代理控制器。
 * @param {object} options
 * @param {{ command: string, args: string[], env?: Record<string, string> }} options.launch
 * @param {string} options.cli
 * @param {string} options.workspace
 * @param {(payload: unknown) => Promise<unknown>} [options.onSendMessage]
 * @param {(payload: unknown) => Promise<unknown>} [options.onExternalOpen]
 * @param {() => { theme?: 'light' | 'dark', locale?: string }} [options.getHostContext]
 * @param {typeof createCompanion} [options.createCompanionImpl]
 */
export function createCompanionProxy({
  launch,
  cli,
  workspace,
  onSendMessage = async () => ({ isError: false }),
  onExternalOpen = async () => ({ ok: true }),
  getHostContext = () => ({}),
  createCompanionImpl = createCompanion,
}) {
  let companion = createCompanionImpl({ launch, cli, workspace })
  const bridgeToken = randomBytes(18).toString('hex')

  /** @type {http.Server | null} */
  let server = null
  /** @type {number | null} */
  let proxyPort = null
  /** @type {Promise<number> | null} */
  let listening = null
  let disposed = false

  /** @type {Set<{ res: http.ServerResponse, heartbeat: ReturnType<typeof setInterval> }>} */
  const sseClients = new Set()

  function broadcastSse(eventName, payload) {
    const encoded = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of [...sseClients]) {
      try {
        client.res.write(encoded)
      } catch {
        clearInterval(client.heartbeat)
        sseClients.delete(client)
      }
    }
  }

  async function resolveTarget() {
    const appUrl = await companion.ensureUrl()
    if (!appUrl) return null
    const parsed = new URL(appUrl)
    return {
      appUrl,
      hostname: parsed.hostname,
      port: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)),
      pathname: parsed.pathname,
    }
  }

  async function handleBridgeRoute(req, res, pathname) {
    const expectedPrefix = `/__orca/${bridgeToken}/`
    if (!pathname.startsWith(expectedPrefix)) {
      sendJson(res, 404, { error: 'Not found' })
      return
    }
    const route = pathname.slice(expectedPrefix.length)

    if (req.method === 'GET' && route === 'health') {
      sendJson(res, 200, {
        ok: true,
        companionRunning: companion.isRunning(),
        sseClients: sseClients.size,
      })
      return
    }

    if (req.method === 'GET' && route === 'events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      })
      res.write(': connected\n\n')
      const heartbeat = setInterval(() => {
        try {
          res.write(': ping\n\n')
        } catch {
          clearInterval(heartbeat)
        }
      }, HEARTBEAT_MS)
      heartbeat.unref?.()
      const client = { res, heartbeat }
      sseClients.add(client)
      req.on('close', () => {
        clearInterval(heartbeat)
        sseClients.delete(client)
      })
      return
    }

    if (req.method === 'POST' && route === 'send-message') {
      try {
        const body = await readJsonBody(req, MAX_MESSAGE_BYTES)
        const result = await onSendMessage(body)
        sendJson(res, 200, result ?? { isError: false })
      } catch (error) {
        const err = /** @type {any} */ (error)
        const status = typeof err?.statusCode === 'number' ? err.statusCode : 500
        sendJson(res, status, { isError: true, error: { message: err?.message || 'Failed to deliver message' } })
      }
      return
    }

    if (req.method === 'POST' && route === 'open') {
      try {
        const body = await readJsonBody(req, MAX_OPEN_BYTES)
        const result = await onExternalOpen(body)
        sendJson(res, 200, result ?? { ok: true })
      } catch (error) {
        const err = /** @type {any} */ (error)
        const status = typeof err?.statusCode === 'number' ? err.statusCode : 500
        sendJson(res, status, { ok: false, error: err?.message || 'Failed to open document' })
      }
      return
    }

    sendJson(res, 404, { error: 'Unknown bridge route' })
  }

  function ensureServer() {
    if (disposed) return Promise.reject(new Error('Companion proxy is disposed'))
    if (proxyPort !== null) return Promise.resolve(proxyPort)
    if (listening !== null) return listening

    listening = new Promise((resolve, reject) => {
      const srv = http.createServer(async (req, res) => {
        const rawUrl = req.url || '/'
        const pathname = rawUrl.split('?')[0]
        if (pathname.startsWith('/__orca/')) {
          await handleBridgeRoute(req, res, pathname)
          return
        }

        const target = await resolveTarget()
        if (!target) {
          res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('MineDesign companion is starting...')
          return
        }

        const isRoot = rawUrl === '/' || rawUrl === '/index.html' || rawUrl.startsWith('/?')
        const upstreamPath = isRoot ? target.pathname : rawUrl
        const isAppPath = isRoot || upstreamPath.startsWith('/app/')

        const headers = { ...req.headers, host: `${target.hostname}:${target.port}` }
        if (isAppPath) headers['accept-encoding'] = 'identity'
        if (headers.origin) headers.origin = `http://${target.hostname}:${target.port}`
        if (headers.referer) {
          try {
            const ref = new URL(headers.referer)
            headers.referer = `http://${target.hostname}:${target.port}${ref.pathname}${ref.search}`
          } catch {
            delete headers.referer
          }
        }

        const upstream = http.request(
          {
            hostname: target.hostname,
            port: target.port,
            path: upstreamPath,
            method: req.method,
            headers,
          },
          (upRes) => {
            const resHeaders = { ...upRes.headers }
            delete resHeaders['x-frame-options']
            const ctype = String(resHeaders['content-type'] || '')
            const shouldPatch = isAppPath && /(?:text\/html|javascript)/i.test(ctype)
            if (!shouldPatch) {
              res.writeHead(upRes.statusCode || 502, resHeaders)
              upRes.pipe(res)
              return
            }

            /** @type {Buffer[]} */
            const chunks = []
            upRes.on('data', (chunk) => chunks.push(chunk))
            upRes.on('end', () => {
              const ctx = getHostContext() || {}
              const body = patchOrcaCompanionHtml(Buffer.concat(chunks).toString('utf8'), {
                bridgeToken,
                initialTheme: ctx.theme,
                initialLocale: ctx.locale,
              })
              const out = Buffer.from(body, 'utf8')
              delete resHeaders['content-encoding']
              delete resHeaders['transfer-encoding']
              resHeaders['content-length'] = String(out.length)
              res.writeHead(upRes.statusCode || 200, resHeaders)
              res.end(out)
            })
          },
        )

        upstream.on('error', (error) => {
          if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
            res.end(`MineDesign proxy error: ${error.message}`)
          } else {
            res.end()
          }
        })

        req.on('aborted', () => upstream.destroy())
        req.pipe(upstream)
      })

      srv.on('upgrade', async (req, socket, head) => {
        const target = await resolveTarget()
        if (!target) {
          socket.destroy()
          return
        }
        const upstream = net.connect(target.port, target.hostname, () => {
          const reqLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`]
          for (let i = 0; i < req.rawHeaders.length; i += 2) {
            const key = req.rawHeaders[i]
            const val = key.toLowerCase() === 'host' ? `${target.hostname}:${target.port}` : req.rawHeaders[i + 1]
            reqLines.push(`${key}: ${val}`)
          }
          upstream.write(`${reqLines.join('\r\n')}\r\n\r\n`)
          if (head && head.length > 0) upstream.write(head)
          upstream.pipe(socket)
          socket.pipe(upstream)
        })
        upstream.on('error', () => socket.destroy())
        socket.on('error', () => upstream.destroy())
      })

      srv.on('error', (error) => {
        listening = null
        reject(error)
      })

      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address()
        proxyPort = typeof addr === 'object' && addr ? addr.port : null
        server = srv
        srv.unref?.()
        listening = null
        if (proxyPort === null) reject(new Error('failed to bind local proxy port'))
        else resolve(proxyPort)
      })
    })

    return listening
  }

  return {
    async ensureServer() {
      const port = await ensureServer()
      return {
        origin: `http://127.0.0.1:${port}`,
        bridgeToken,
      }
    },

    async ensureAppUrl() {
      const [target, port] = await Promise.all([resolveTarget(), ensureServer()])
      if (!target || !port) return null
      const origin = `http://127.0.0.1:${port}`
      return {
        origin,
        appUrl: `${origin}${target.pathname}`,
        bridgeToken,
      }
    },

    async open(path, kind = 'design') {
      return companion.open(path, kind)
    },

    pushOpenDoc(doc) {
      broadcastSse('open-doc', doc)
    },

    pushHostContext(ctx) {
      broadcastSse('host-context', ctx)
    },

    getStatus() {
      return {
        origin: proxyPort !== null ? `http://127.0.0.1:${proxyPort}` : null,
        bridgeToken,
        companionRunning: companion.isRunning(),
        sseClients: sseClients.size,
      }
    },

    async restartCompanion() {
      companion.dispose()
      companion = createCompanionImpl({ launch, cli, workspace })
      return this.ensureAppUrl()
    },

    dispose() {
      disposed = true
      for (const client of [...sseClients]) {
        clearInterval(client.heartbeat)
        try {
          client.res.end()
        } catch {
          /* 已关闭 */
        }
      }
      sseClients.clear()
      companion.dispose()
      try {
        server?.close()
      } catch {
        /* 已关闭 */
      }
      server = null
      proxyPort = null
    },
  }
}
