/**
 * 将 MineDesign MCP 工具的 `structuredContent` 投影为模型可读文本（≤ 4 KiB）。
 *
 * @module orca-minedesign/src/projection
 */

const TOOL_PREFIX = 'mcp__minedesign__'
const MAX_BYTES = 4096
const SUMMARY_BYTES = 3072
const BODY_BYTES = 3500

function truncationNotice(total) {
  return `\n…（已截断，原文 ${String(total)} 字节）`
}

const LEFT_ALONE = new Set([
  'design_check',
  'design_system_check',
  'design_import_asset',
  'design_system_import_asset',
])

function bytesOf(value) {
  return Buffer.byteLength(value, 'utf8')
}

function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function listOf(value) {
  return Array.isArray(value) ? value : []
}

function scalar(value) {
  if (typeof value === 'string') return text(value)
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return String(value)
  return null
}

function headBytes(value, maxBytes) {
  if (maxBytes <= 0) return ''
  let used = 0
  let out = ''
  for (const character of value) {
    const cost = bytesOf(character)
    if (used + cost > maxBytes) break
    out += character
    used += cost
  }
  return out
}

function clip(value, maxBytes) {
  const total = bytesOf(value)
  if (total <= maxBytes) return value
  const notice = truncationNotice(total)
  const budget = maxBytes - bytesOf(notice)
  if (budget <= 0) return headBytes(value, maxBytes)
  return headBytes(value, budget) + notice
}

function compact(value, maxBytes = SUMMARY_BYTES) {
  try {
    const json = JSON.stringify(value)
    if (typeof json !== 'string') return String(json)
    return clip(json, maxBytes)
  } catch {
    return '（无法序列化）'
  }
}

function describe(value, maxBytes = SUMMARY_BYTES) {
  const simple = scalar(value)
  if (simple !== null) return simple
  if (value !== null && typeof value === 'object') return compact(value, maxBytes)
  return null
}

function documentLine(document) {
  if (document === null || typeof document !== 'object') return null
  const entry = /** @type {Record<string, unknown>} */ (document)
  const title = text(entry.title) ?? text(entry.path) ?? '未命名作品'
  const editorUrl = text(entry.editorUrl)
  const id = text(entry.id)
  const idSuffix = id === null ? '' : `（id ${id}）`
  if (editorUrl === null) {
    return `当前打开：${title} — 没有 editorUrl${idSuffix}（不要编造链接，重新调用 minedesign_open_document）`
  }
  return `当前打开：${title} — ${editorUrl}${idSuffix}`
}

function documentLines(documents) {
  /** @type {string[]} */
  const lines = []
  for (const document of documents) {
    const line = documentLine(document)
    if (line !== null) lines.push(line)
  }
  return lines
}

function projectOpen(payload) {
  const documents = listOf(payload.documents)
  const lines = documentLines(documents)
  if (lines.length > 0) return lines.join('\n')
  if (documents.length === 0) {
    return '没有打开的作品。需要编辑器时调用 minedesign_open_document，它会返回 editorUrl。'
  }
  return '作品列表格式无法识别（documents 里没有可用条目）。'
}

function projectOpenDocument(payload) {
  const line = documentLine(payload.document)
  if (line === null) {
    return '没有拿到编辑器会话（document 缺失）。需要时重新调用 minedesign_open_document。'
  }
  return line
}

function projectEvents(payload) {
  const events = listOf(payload.events)
  const cursor = scalar(payload.cursor)
  const tail = cursor === null ? '' : `，cursor ${cursor}`
  const head = events.length === 0
    ? `MineDesign 事件：没有外部改动${tail}`
    : `MineDesign 事件：有外部改动（${String(events.length)} 条${tail}）`
  return `${head}\n摘要：${compact(events)}`
}

function projectAnnotations(payload) {
  const annotations = listOf(payload.annotations)
  return `MineDesign 标注：${String(annotations.length)} 条\n摘要：${compact(annotations)}`
}

function projectPrepareFeedback(payload) {
  const annotations = listOf(payload.annotations)
  /** @type {string[]} */
  const parts = []
  const version = scalar(payload.version)
  if (version !== null) parts.push(`版本 ${version}`)
  parts.push(`${String(annotations.length)} 条标注`)
  if (typeof payload.stale === 'boolean') parts.push(`已过期：${payload.stale ? '是' : '否'}`)
  return `MineDesign 反馈准备：${parts.join('，')}\n摘要：${compact(annotations)}`
}

function projectAbout(payload) {
  /** @type {string[]} */
  const lines = []
  const version = scalar(payload.version)
  if (version !== null) lines.push(`- 版本：${version}`)
  const status = describe(payload.status)
  if (status !== null) lines.push(`- 更新状态：${status}`)
  const job = payload.job
  if (job !== null && typeof job === 'object') {
    const state = scalar(/** @type {Record<string, unknown>} */ (job).state)
    if (state !== null) lines.push(`- 更新任务：${state}`)
  }
  const settings = payload.settings
  if (settings !== null && typeof settings === 'object') {
    const language = scalar(/** @type {Record<string, unknown>} */ (settings).language)
    if (language !== null) lines.push(`- 界面语言：${language}`)
  }
  if (lines.length === 0) return undefined
  return `MineDesign 状态\n${lines.join('\n')}`
}

function projectSettings(payload) {
  /** @type {string[]} */
  const lines = []
  const language = scalar(payload.language)
  if (language !== null) lines.push(`- 界面语言：${language}`)
  const error = describe(payload.error)
  if (error !== null) lines.push(`- 错误：${error}`)
  if (lines.length === 0) return undefined
  return `MineDesign 设置\n${lines.join('\n')}`
}

function projectShell(payload) {
  const build = scalar(payload.build)
  const html = payload.html
  const size = typeof html === 'string' ? bytesOf(html) : null
  if (build === null && size === null) return undefined
  const parts = [build === null ? 'build 未知' : `build ${build}`]
  parts.push(size === null ? 'html 缺失' : `html ${String(size)} 字节（整份外壳未载入上下文）`)
  return `MineDesign 编辑器外壳：${parts.join('，')}`
}

const HTTP_FIELDS = ['status', 'statusCode', 'ok', 'method', 'url', 'contentType']
const HTTP_BODY_FIELDS = ['body', 'text', 'content', 'data']

function projectHttp(payload) {
  /** @type {string[]} */
  const facts = []
  for (const key of HTTP_FIELDS) {
    const value = scalar(payload[key])
    if (value !== null) facts.push(`${key} ${value}`)
  }

  /** @type {string | null} */
  let body = null
  for (const key of HTTP_BODY_FIELDS) {
    const value = payload[key]
    if (typeof value === 'string') {
      body = value
      break
    }
    if (value !== null && typeof value === 'object') {
      body = compact(value, BODY_BYTES)
      break
    }
  }

  const head = facts.length === 0
    ? 'MineDesign 代理响应'
    : `MineDesign 代理响应：${facts.join('，')}`
  if (body === null) return `${head}\n${compact(payload)}`
  return `${head}\n正文（${String(bytesOf(body))} 字节）：${clip(body, BODY_BYTES)}`
}

function projectReload(payload) {
  const documents = listOf(payload.documents)
  const lines = documentLines(documents)
  if (lines.length === 0) {
    return documents.length === 0
      ? 'MineDesign 重新加载：没有打开的作品'
      : 'MineDesign 重新加载：作品列表格式无法识别'
  }
  return [`MineDesign 重新加载：${String(lines.length)} 份作品`, ...lines].join('\n')
}

function projectUpdate(payload) {
  return `MineDesign 更新：${compact(payload)}`
}

const PROJECTORS = {
  minedesign_open: projectOpen,
  minedesign_open_document: projectOpenDocument,
  minedesign_events: projectEvents,
  minedesign_annotations: projectAnnotations,
  minedesign_prepare_feedback: projectPrepareFeedback,
  minedesign_about: projectAbout,
  minedesign_settings: projectSettings,
  minedesign_shell: projectShell,
  minedesign_http: projectHttp,
  minedesign_reload: projectReload,
  minedesign_update: projectUpdate,
}

/**
 * 将 MineDesign MCP 工具返回投影为一条可读文本块（无需投影时返回 undefined）。
 * @param {{ name?: unknown, result?: unknown }} [input]
 * @returns {{ type: 'text', text: string }[] | undefined}
 */
export function enrichMineDesignResult(input) {
  try {
    const { name, result } = input ?? {}
    if (typeof name !== 'string' || !name.startsWith(TOOL_PREFIX)) return undefined
    if (result === null || typeof result !== 'object') return undefined

    const outcome = /** @type {{ isError?: unknown, value?: unknown }} */ (result)
    if (outcome.isError === true) return undefined

    const value = outcome.value
    if (value === null || typeof value !== 'object') return undefined
    const payload = /** @type {{ structuredContent?: unknown }} */ (value).structuredContent
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined

    const suffix = name.slice(TOOL_PREFIX.length)
    if (LEFT_ALONE.has(suffix)) return undefined
    if (!Object.hasOwn(PROJECTORS, suffix)) return undefined

    const project = PROJECTORS[/** @type {keyof typeof PROJECTORS} */ (suffix)]
    const body = project(/** @type {Record<string, unknown>} */ (payload))
    if (typeof body !== 'string' || body.trim() === '') return undefined

    return [{ type: 'text', text: clip(body, MAX_BYTES) }]
  } catch {
    return undefined
  }
}
