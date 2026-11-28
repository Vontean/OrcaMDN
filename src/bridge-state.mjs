/**
 * 管理 Worker 与 MCP 代理之间的运行时发现文件（写入 `~/.orca/minedesign-bridge.json`，不触碰 `~/.minedesign`）。
 *
 * @module orca-minedesign/src/bridge-state
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_BRIDGE_FILENAME = 'minedesign-bridge.json'

/**
 * 返回运行时桥状态文件路径。
 * @returns {string}
 */
export function getBridgeStatePath() {
  const override = process.env.ORCA_MINEDESIGN_BRIDGE_FILE
  if (typeof override === 'string' && override.trim() !== '') {
    return resolve(override.trim())
  }
  return join(homedir(), '.orca', DEFAULT_BRIDGE_FILENAME)
}

/**
 * 定位本插件内的 `bin/mdn-mcp.mjs` 绝对路径。
 * @returns {string | null}
 */
export function resolvePluginMcpEntry() {
  /** @type {string[]} */
  const candidates = []
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    candidates.push(resolve(here, '..', 'bin', 'mdn-mcp.mjs'))
  } catch {
    /* 忽略异常 URL */
  }
  candidates.push(resolve(process.cwd(), 'bin', 'mdn-mcp.mjs'))

  const home = homedir()
  const pluginRoots = [
    join(home, 'Library', 'Application Support', 'orca', 'plugins'),
    join(home, '.config', 'orca', 'plugins'),
    process.env.APPDATA ? join(process.env.APPDATA, 'orca', 'plugins') : '',
  ].filter(Boolean)

  for (const base of pluginRoots) {
    try {
      for (const dir of readdirSync(base)) {
        if (dir === 'minedesign' || dir.endsWith('.minedesign')) {
          candidates.push(join(base, dir, 'bin', 'mdn-mcp.mjs'))
        }
      }
    } catch {
      /* 目录不存在时跳过 */
    }
  }

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return null
}

/**
 * 检查进程是否仍然存活。
 * @param {unknown} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error)?.code === 'EPERM'
  }
}

/**
 * 原子写入桥状态文件（权限 0o600）。
 * @param {{ pid: number, origin: string, bridgeToken: string, workspace?: string | null, mcpEntry?: string | null, startedAt?: number }} state
 * @returns {string}
 */
export function writeBridgeState(state) {
  const file = getBridgeStatePath()
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  const payload = JSON.stringify(
    {
      pid: state.pid,
      origin: state.origin,
      bridgeToken: state.bridgeToken,
      workspace: state.workspace ?? null,
      mcpEntry: state.mcpEntry ?? resolvePluginMcpEntry(),
      startedAt: state.startedAt ?? Date.now(),
    },
    null,
    2,
  )
  writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
  return file
}

/**
 * 读取当前有效的桥状态；若不存在或对应 Worker PID 已退出则返回 null。
 * @returns {{ pid: number, origin: string, bridgeToken: string, workspace: string | null, mcpEntry: string | null, startedAt: number | null } | null}
 */
export function readBridgeState() {
  const file = getBridgeStatePath()
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    if (!isPidAlive(parsed.pid)) return null
    if (typeof parsed.origin !== 'string' || !parsed.origin.startsWith('http://')) return null
    if (typeof parsed.bridgeToken !== 'string' || parsed.bridgeToken === '') return null
    return {
      pid: parsed.pid,
      origin: parsed.origin,
      bridgeToken: parsed.bridgeToken,
      workspace: typeof parsed.workspace === 'string' ? parsed.workspace : null,
      mcpEntry: typeof parsed.mcpEntry === 'string' ? parsed.mcpEntry : null,
      startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : null,
    }
  } catch {
    return null
  }
}

/**
 * 仅当桥文件归属于 expectedPid 时清理，避免误删其他活跃 Worker 的状态。
 * @param {number} expectedPid
 */
export function clearBridgeState(expectedPid) {
  const file = getBridgeStatePath()
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && parsed.pid === expectedPid) {
      unlinkSync(file)
    }
  } catch {
    /* 不存在或无法读取时忽略 */
  }
}
