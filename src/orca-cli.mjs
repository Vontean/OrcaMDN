/**
 * Orca CLI 封装：发现可执行的 `orca` CLI，并以无 shell 的 `execFile` 管理内置浏览器分屏、Agent 列表与消息投递。
 *
 * @module orca-minedesign/src/orca-cli
 */

import { execFile } from 'node:child_process'
import { statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { expandHome } from './install.mjs'

const DEFAULT_TIMEOUT_MS = 15_000

/** @param {string} file */
function defaultIsFile(file) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

/**
 * 按优先级解析本机 Orca CLI 路径（解决 Worker 环境变量白名单不带 ORCA_CLI_COMMAND 的情况）。
 * @param {object} [options]
 * @param {string} [options.configuredPath]
 * @param {string} [options.execPath]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {(path: string) => boolean} [options.isFile]
 * @param {NodeJS.Platform} [options.platform]
 * @returns {string | null}
 */
export function resolveOrcaCli({
  configuredPath = '',
  execPath = process.execPath,
  env = process.env,
  isFile = defaultIsFile,
  platform = process.platform,
} = {}) {
  const candidates = []
  const binaryNames = platform === 'win32' ? ['orca.exe', 'orca.cmd', 'orca'] : ['orca']

  if (typeof configuredPath === 'string' && configuredPath.trim() !== '') {
    candidates.push(resolve(expandHome(configuredPath.trim())))
  }
  if (typeof env.ORCA_CLI_COMMAND === 'string' && env.ORCA_CLI_COMMAND.trim() !== '') {
    candidates.push(env.ORCA_CLI_COMMAND.trim())
  }

  // 从 Orca Helper / Electron execPath 向上查找 app bundle 内的 bin/orca
  let dir = dirname(execPath)
  for (let depth = 0; depth < 7; depth += 1) {
    for (const bin of binaryNames) {
      candidates.push(join(dir, 'Resources', 'bin', bin))
      candidates.push(join(dir, 'Contents', 'Resources', 'bin', bin))
      candidates.push(join(dir, 'bin', bin))
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  if (platform === 'darwin') {
    candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  }

  const pathBinNames = platform === 'linux' ? ['orca-ide', 'orca'] : binaryNames
  for (const entry of String(env.PATH ?? '').split(delimiter)) {
    if (!entry) continue
    for (const bin of pathBinNames) {
      const candidate = join(entry, bin)
      // Linux 上 /usr/bin/orca 通常是 GNOME 屏幕阅读器
      if (platform === 'linux' && candidate === '/usr/bin/orca') continue
      candidates.push(candidate)
    }
  }

  for (const candidate of candidates) {
    if (candidate && isFile(candidate)) return candidate
  }
  return null
}

/**
 * 执行一条 Orca CLI JSON 命令。
 * @param {string} cliPath
 * @param {string[]} args
 * @param {{ execFileImpl?: typeof execFile, timeoutMs?: number }} [options]
 * @returns {Promise<any>}
 */
export async function runOrcaJson(cliPath, args, { execFileImpl = execFile, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!cliPath) throw new Error('Orca CLI path is unavailable')

  const stdout = await new Promise((resolvePromise, rejectPromise) => {
    execFileImpl(
      cliPath,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (error, out, err) => {
        const textOut = typeof out === 'string' ? out.trim() : ''
        if (error) {
          if (textOut) {
            try {
              const parsedErr = JSON.parse(textOut)
              if (parsedErr && parsedErr.error?.message) {
                const wrapped = new Error(parsedErr.error.message)
                /** @type {any} */ (wrapped).code = parsedErr.error.code
                rejectPromise(wrapped)
                return
              }
            } catch {
              /* 回退通用错误 */
            }
          }
          const stderrText = typeof err === 'string' ? err.trim() : ''
          rejectPromise(new Error(stderrText || error.message))
          return
        }
        resolvePromise(textOut)
      },
    )
  })

  let parsed = null
  try {
    parsed = JSON.parse(stdout)
  } catch {
    const lines = String(stdout).split(/\r?\n/u).map((l) => l.trim()).filter(Boolean)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        parsed = JSON.parse(lines[i])
        break
      } catch {
        /* 继续尝试上一行 */
      }
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Invalid JSON from orca ${args.join(' ')}`)
  }
  if (parsed.ok === false) {
    const err = new Error(parsed.error?.message || `orca ${args[0]} failed`)
    /** @type {any} */ (err).code = parsed.error?.code
    throw err
  }
  return parsed
}

/**
 * 列出当前打开的内置浏览器标签页。
 * @param {string} cliPath
 * @param {{ execFileImpl?: typeof execFile, timeoutMs?: number }} [options]
 */
export async function listTabs(cliPath, options) {
  const res = await runOrcaJson(cliPath, ['tab', 'list', '--json'], options)
  return Array.isArray(res?.result?.tabs) ? res.result.tabs : []
}

/**
 * 在内置浏览器中复用已有 MineDesign 标签页，或新建分屏标签页。
 * @param {string} cliPath
 * @param {{ url: string, urlPrefix?: string, split?: string, worktree?: string }} params
 * @param {{ execFileImpl?: typeof execFile, timeoutMs?: number }} [options]
 */
export async function openOrFocusTab(cliPath, { url, urlPrefix = url, split = 'right', worktree }, options) {
  /** @type {any[]} */
  let tabs = []
  try {
    tabs = await listTabs(cliPath, options)
  } catch {
    tabs = []
  }

  const existing = tabs.find((tab) => typeof tab?.url === 'string' && tab.url.startsWith(urlPrefix))
  if (existing) {
    const pageId = existing.browserPageId ?? existing.pageId ?? existing.id
    if (typeof pageId === 'string' && pageId !== '') {
      const switched = await runOrcaJson(cliPath, ['tab', 'switch', '--page', pageId, '--focus', '--json'], options)
      return { action: 'switched', tabId: pageId, result: switched }
    }
    if (typeof existing.index === 'number') {
      const switched = await runOrcaJson(cliPath, ['tab', 'switch', '--index', String(existing.index), '--focus', '--json'], options)
      return { action: 'switched', tabId: String(existing.index), result: switched }
    }
  }

  const args = ['tab', 'create', '--url', url, '--split', split || 'right', '--focus', '--json']
  if (typeof worktree === 'string' && worktree.trim() !== '') {
    args.push('--worktree', worktree.trim())
  }
  const created = await runOrcaJson(cliPath, args, options)
  const tabId = created?.result?.browserPageId ?? created?.result?.pageId ?? created?.result?.id ?? null
  return { action: 'created', tabId, result: created }
}

/**
 * 列出 Orca 管理的 Chat 与 Terminal Agent，规范化为回传目标列表。
 * @param {string} cliPath
 * @param {{ worktree?: string, execFileImpl?: typeof execFile, timeoutMs?: number }} [options]
 */
export async function listAgents(cliPath, options = {}) {
  const args = ['agent', 'list']
  if (typeof options?.worktree === 'string' && options.worktree.trim() !== '') {
    args.push('--worktree', options.worktree.trim())
  }
  args.push('--json')
  const res = await runOrcaJson(cliPath, args, options)
  const rows = Array.isArray(res?.result?.agents) ? res.result.agents : []
  return rows
    .filter((row) => row && typeof row === 'object')
    .map((row) => {
      const sessionId = typeof row.orcaSessionId === 'string' && row.orcaSessionId !== '' ? row.orcaSessionId : null
      const terminalId = typeof row.terminalId === 'string' && row.terminalId !== '' ? row.terminalId : null
      const isChat = row.kind === 'chat' || (terminalId === null && sessionId !== null)
      const id = isChat && sessionId
        ? `chat:${sessionId}`
        : terminalId
          ? `term:${terminalId}`
          : sessionId
            ? `chat:${sessionId}`
            : ''
      const title = String(row.title || row.workspace || row.agent || sessionId || terminalId || 'Agent')
      return {
        id,
        kind: /** @type {'chat' | 'terminal'} */ (isChat ? 'chat' : 'terminal'),
        agent: typeof row.agent === 'string' ? row.agent : null,
        title,
        workspace: typeof row.workspace === 'string' ? row.workspace : null,
        worktreeId: typeof row.worktreeId === 'string' ? row.worktreeId : null,
        state: typeof row.state === 'string' ? row.state : 'done',
        sessionId,
        terminalId,
        updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : null,
      }
    })
    .filter((target) => target.id !== '')
}

/**
 * 通过 `orca orchestration send --body-file` 向 Orca Chat 会话发送反馈。
 * @param {string} cliPath
 * @param {{ sessionId: string, subject?: string, body: string }} params
 * @param {{ execFileImpl?: typeof execFile, timeoutMs?: number }} [options]
 */
export async function sendToChatSession(cliPath, { sessionId, subject = 'MineDesign Feedback', body }, options) {
  const tmpFile = join(tmpdir(), `orca-mdn-msg-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`)
  writeFileSync(tmpFile, body, { encoding: 'utf8', mode: 0o600 })
  try {
    return await runOrcaJson(
      cliPath,
      ['orchestration', 'send', '--to', `orca_session_id:${sessionId}`, '--subject', subject, '--body-file', tmpFile, '--json'],
      options,
    )
  } finally {
    try {
      unlinkSync(tmpFile)
    } catch {
      /* 忽略临时文件清理失败 */
    }
  }
}
