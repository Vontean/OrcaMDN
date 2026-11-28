/**
 * Orca MCP 行协议代理：Orca Agent ⇄ MineDesign (`mdn mcp`)。
 *
 * 1. `initialize`：追加面向 Orca 多种 Agent 的操作指引与本机只读技能路径；
 * 2. `tools/list`：放开模型需直接调用的标注/事件类工具（`["model", "app"]`）；
 * 3. `tools/call`：将 `structuredContent` 投影为模型可读文本，并在打开作品时通知 Orca 插件 Worker。
 *
 * @module orca-minedesign/src/mcp-proxy
 */

import { enrichMineDesignResult } from './projection.mjs'

export const MODEL_VISIBLE_TOOLS = new Set([
  'minedesign_events',
  'minedesign_annotations',
  'minedesign_prepare_feedback',
  'minedesign_about',
  'minedesign_settings',
  'minedesign_resolve_feedback',
])

const OPEN_TOOLS = new Set(['minedesign_open_document', 'minedesign_open', 'minedesign_reload'])

export const INSTRUCTIONS = `MineDesign 是本机设计稿与设计系统编辑器，已通过 Orca 插件接入内置浏览器分屏并打通 Send to chat 回传。
- 做界面、网页、海报、图表、原型设计稿前，先只读读取本机上游技能：~/.minedesign/marketplace/plugins/minedesign/skills/design/SKILL.md；做设计系统先读取 ~/.minedesign/marketplace/plugins/minedesign/skills/design-system/SKILL.md（并跳过 Codex 专属的 space_list 步骤）。
- 所有作品目录必须位于 MineDesign 工作目录内（默认 ~/MineDesign，可在 ~/.minedesign/install.json 确认）。
- 写完或修改后先运行 design_check / design_system_check 至零问题，再调 minedesign_open_document（kind 为 design 或 design-system），插件会自动在 Orca 右侧分屏打开或刷新画板。
- 读取用户在编辑器里的改动用 minedesign_events（path 传 <editorPath>__deck/events，不要传作品目录），读取标注用 minedesign_annotations（传文档 id）。`

/**
 * 提取打开类工具结果中的文档列表。
 * @param {unknown} structured
 * @returns {{ id?: string, path: string, kind: 'design' | 'design-system', title?: string }[]}
 */
export function documentsOf(structured) {
  if (structured === null || typeof structured !== 'object') return []
  const payload = /** @type {Record<string, unknown>} */ (structured)
  const list = Array.isArray(payload.documents) ? payload.documents : payload.document ? [payload.document] : []
  /** @type {{ id?: string, path: string, kind: 'design' | 'design-system', title?: string }[]} */
  const out = []
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') continue
    const rec = /** @type {Record<string, unknown>} */ (entry)
    if (typeof rec.path === 'string' && rec.path !== '') {
      out.push({
        ...(typeof rec.id === 'string' && rec.id !== '' ? { id: rec.id } : {}),
        path: rec.path,
        kind: rec.kind === 'design-system' ? 'design-system' : 'design',
        ...(typeof rec.title === 'string' && rec.title !== '' ? { title: rec.title } : {}),
      })
    }
  }
  return out
}

/**
 * 放开模型侧可见工具的 `_meta.ui.visibility`。
 * @param {any} tool
 */
export function adaptTool(tool) {
  if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string') return tool
  if (!MODEL_VISIBLE_TOOLS.has(tool.name)) return tool

  const meta = tool._meta !== null && typeof tool._meta === 'object' ? { ...tool._meta } : {}
  if (meta.ui !== null && typeof meta.ui === 'object') {
    const current = Array.isArray(meta.ui.visibility) ? meta.ui.visibility : []
    const next = Array.from(new Set([...current, 'model', 'app']))
    meta.ui = { ...meta.ui, visibility: next }
  }
  return { ...tool, _meta: meta }
}

/**
 * 创建双向 MCP 行协议代理。
 * @param {object} options
 * @param {(line: string) => void} options.toClient
 * @param {(line: string) => void} options.toServer
 * @param {(event: { toolName: string, documents: ReturnType<typeof documentsOf> }) => Promise<{ note?: string } | void>} [options.onOpen]
 */
export function createMcpProxy({ toClient, toServer, onOpen = null }) {
  /** @type {Map<string, { kind: 'initialize' } | { kind: 'tools/list' } | { kind: 'tool', name: string }>} */
  const pending = new Map()
  let chain = Promise.resolve()

  const keyOf = (id) => `${typeof id}:${String(id)}`

  const fromClient = (line) => {
    try {
      const message = JSON.parse(line)
      if (message && message.id !== undefined && typeof message.method === 'string') {
        if (message.method === 'initialize') {
          pending.set(keyOf(message.id), { kind: 'initialize' })
        } else if (message.method === 'tools/list') {
          pending.set(keyOf(message.id), { kind: 'tools/list' })
        } else if (message.method === 'tools/call' && typeof message.params?.name === 'string') {
          pending.set(keyOf(message.id), { kind: 'tool', name: message.params.name })
        }
      }
    } catch {
      /* 非 JSON 行原样透传 */
    }
    toServer(line)
  }

  const rewrite = async (message, request) => {
    const result = message.result
    if (result === null || typeof result !== 'object') return message

    if (request.kind === 'initialize') {
      const own = typeof result.instructions === 'string' && result.instructions.trim() !== ''
        ? `${result.instructions}\n\n`
        : ''
      return { ...message, result: { ...result, instructions: own + INSTRUCTIONS } }
    }

    if (request.kind === 'tools/list') {
      if (!Array.isArray(result.tools)) return message
      return { ...message, result: { ...result, tools: result.tools.map(adaptTool) } }
    }

    if (result.isError === true) return message

    /** @type {{ type: 'text', text: string }[]} */
    const extraBlocks = []

    const projected = enrichMineDesignResult({
      name: `mcp__minedesign__${request.name}`,
      result: { value: result },
    })
    if (Array.isArray(projected)) extraBlocks.push(...projected)

    if (onOpen && OPEN_TOOLS.has(request.name)) {
      const documents = documentsOf(result.structuredContent)
      if (documents.length > 0 || request.name === 'minedesign_open') {
        try {
          const outcome = await onOpen({ toolName: request.name, documents })
          if (outcome && typeof outcome.note === 'string' && outcome.note.trim() !== '') {
            extraBlocks.push({ type: 'text', text: outcome.note.trim() })
          }
        } catch {
          /* 打开通知失败不应破坏工具本身返回 */
        }
      }
    }

    if (extraBlocks.length === 0) return message
    const content = Array.isArray(result.content) ? result.content : []
    return { ...message, result: { ...result, content: [...content, ...extraBlocks] } }
  }

  const fromServer = (line) => {
    /** @type {any} */
    let message = null
    try {
      message = JSON.parse(line)
    } catch {
      message = null
    }
    const key = message && message.id !== undefined && message.method === undefined ? keyOf(message.id) : null
    const request = key === null ? undefined : pending.get(key)
    if (key !== null) pending.delete(key)

    chain = chain.then(async () => {
      if (request === undefined) {
        toClient(line)
        return
      }
      try {
        toClient(JSON.stringify(await rewrite(message, request)))
      } catch {
        toClient(line)
      }
    })
  }

  return { fromClient, fromServer, idle: () => chain }
}
