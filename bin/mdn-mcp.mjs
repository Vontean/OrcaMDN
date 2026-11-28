#!/usr/bin/env node
/**
 * Orca 为各类 Agent 拉起的 MineDesign stdio MCP 入口。
 *
 * 1. 只读解析本机 MineDesign（src/install.mjs）；
 * 2. 拉起 `mdn mcp` 子进程并通过 src/mcp-proxy.mjs 代理协议；
 * 3. 调用打开类工具时优先通知 Orca Worker 自动在右侧分屏打开并切换画板；
 *    若 Worker 未运行或不可达，则优雅降级为本进程伴生应用并返回完整应用地址。
 */

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { readBridgeState } from '../src/bridge-state.mjs'
import { createCompanion } from '../src/companion.mjs'
import { resolveInstall } from '../src/install.mjs'
import { createMcpProxy } from '../src/mcp-proxy.mjs'

const PREFIX = '[orca-minedesign]'

/** @param {string} reason @returns {never} */
function fail(reason) {
  process.stderr.write(`${PREFIX} ${reason}\n`)
  process.exit(1)
}

const resolved = resolveInstall()
if (!resolved.ok) fail(resolved.reason)
const { install } = resolved

const env = { ...process.env, ...(install.launch.env ?? {}) }
const child = spawn(install.launch.command, install.launch.args, {
  stdio: ['pipe', 'pipe', 'inherit'],
  env,
})
child.on('error', (error) => fail(`无法启动 MineDesign MCP (${install.cli}): ${error.message}`))

/** @type {ReturnType<typeof createCompanion> | null} */
let fallbackCompanion = null

function ensureFallbackCompanion() {
  if (!fallbackCompanion) {
    fallbackCompanion = createCompanion({
      launch: install.launch,
      cli: install.cli,
      workspace: install.workspace,
    })
  }
  return fallbackCompanion
}

async function notifyOrcaWorker({ toolName, documents }) {
  const caller = {
    sessionId: process.env.ORCA_AGENT_SESSION_ID || null,
    terminalHandle: process.env.ORCA_TERMINAL_HANDLE || null,
    cwd: process.cwd(),
  }

  const bridge = readBridgeState()
  if (bridge) {
    try {
      const response = await fetch(`${bridge.origin}/__orca/${bridge.bridgeToken}/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolName, documents, caller }),
      })
      if (response.ok) {
        const data = await response.json().catch(() => null)
        if (data && data.ok) {
          const urlText = data.appUrl ? `：${data.appUrl}` : ''
          return { note: `已在 Orca 内置浏览器同步打开 MineDesign${urlText}` }
        }
      }
    } catch {
      /* 降级为本地伴生进程 */
    }
  }

  const companion = ensureFallbackCompanion()
  const appUrl = await companion.ensureUrl()
  for (const doc of documents) {
    await companion.open(doc.path, doc.kind)
  }
  if (appUrl) {
    return {
      note: `MineDesign Worker 未连接，已由本地伴生应用打开。完整应用地址：${appUrl}（可用 orca tab create --url "${appUrl}" --split right 打开查看）`,
    }
  }
  return undefined
}

const proxy = createMcpProxy({
  toClient: (line) => process.stdout.write(`${line}\n`),
  toServer: (line) => child.stdin.write(`${line}\n`),
  onOpen: notifyOrcaWorker,
})

createInterface({ input: process.stdin, crlfDelay: Infinity })
  .on('line', proxy.fromClient)
  .on('close', () => {
    child.stdin.end()
  })

createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', proxy.fromServer)

const shutdown = () => {
  fallbackCompanion?.dispose()
  try {
    child.kill('SIGTERM')
  } catch {
    /* 已退出 */
  }
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    shutdown()
    process.exit(0)
  })
}

child.on('exit', async (code) => {
  await proxy.idle()
  fallbackCompanion?.dispose()
  process.exit(code ?? 1)
})
