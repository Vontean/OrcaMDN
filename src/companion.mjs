/**
 * 托管 MineDesign 伴生应用进程（非 MCP 模式，提供完整 `/app/<token>/` 应用界面）。
 *
 * @module orca-minedesign/src/companion
 */

import { spawn } from 'node:child_process'

const DEFAULT_TIMEOUT_MS = 30_000
const URL_LINE = /MineDesign: (https?:\/\/\S+)/u

/**
 * 创建伴生应用控制器。
 * @param {object} options
 * @param {{ command: string, args: string[], env?: Record<string, string> }} options.launch
 * @param {string} options.cli
 * @param {string} options.workspace
 * @param {typeof spawn} [options.spawnImpl]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 */
export function createCompanion({ launch, cli, workspace, spawnImpl = spawn, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null
  /** @type {string | null} */
  let url = null
  /** @type {string | null} */
  let origin = null
  /** @type {string | null} */
  let token = null
  /** @type {Promise<string | null> | null} */
  let starting = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let budget = null
  let disposed = false

  const adopt = (appUrl) => {
    url = appUrl
    try {
      origin = new URL(appUrl).origin
      token = /\/app\/([0-9a-z]+)\//iu.exec(appUrl)?.[1] ?? null
    } catch {
      origin = null
      token = null
    }
  }

  const startOnce = () => {
    if (disposed) return Promise.resolve(null)
    if (child !== null && url !== null) return Promise.resolve(url)
    if (starting !== null) return starting

    starting = new Promise((resolve) => {
      /** @type {import('node:child_process').ChildProcess | null} */
      let proc = null
      let settled = false
      let buffer = ''

      const finish = (value) => {
        if (settled) return
        settled = true
        starting = null
        if (budget !== null) {
          clearTimeout(budget)
          budget = null
        }
        resolve(value)
      }

      try {
        proc = spawnImpl(launch.command, [cli, '--workspace', workspace], {
          stdio: ['ignore', 'pipe', 'ignore'],
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...(launch.env ?? {}) },
        })
      } catch {
        finish(null)
        return
      }

      child = proc
      budget = setTimeout(() => finish(url), timeoutMs)

      proc.stdout?.on('data', (chunk) => {
        buffer += String(chunk)
        const match = URL_LINE.exec(buffer)
        if (match === null) return
        adopt(match[1])
        finish(url)
      })
      proc.on('error', () => {
        child = null
        finish(null)
      })
      proc.on('exit', () => {
        child = null
        url = null
        origin = null
        token = null
        finish(null)
      })
    })

    return starting
  }

  return {
    appUrl: () => url,
    isRunning: () => child !== null && url !== null && !disposed,

    async ensureUrl() {
      if (url !== null) return url
      return startOnce()
    },

    /**
     * 请求伴生应用打开指定作品。
     * @param {string} path
     * @param {string} [kind]
     * @returns {Promise<boolean>}
     */
    async open(path, kind = 'design') {
      const appUrl = await this.ensureUrl()
      if (appUrl === null || origin === null || token === null || typeof path !== 'string' || path === '') return false
      try {
        const response = await fetchImpl(`${origin}/api/${token}/open`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path, kind }),
        })
        return response.ok === true
      } catch {
        return false
      }
    },

    dispose() {
      disposed = true
      if (budget !== null) {
        clearTimeout(budget)
        budget = null
      }
      const proc = child
      child = null
      url = null
      origin = null
      token = null
      try {
        proc?.kill('SIGTERM')
      } catch {
        /* 已退出 */
      }
    },
  }
}
