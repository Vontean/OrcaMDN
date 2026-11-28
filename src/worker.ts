import type { OrcaWorkerApi } from 'orca/worker'
import type { ActiveDocument, AgentTarget, DeliveryRecord, MineDesignState, WorkspaceDoc } from './protocol.ts'
import {
  clearBridgeState,
  readBridgeState,
  resolvePluginMcpEntry,
  writeBridgeState,
} from './bridge-state.mjs'
import { createCompanionProxy } from './companion-proxy.mjs'
import { resolveInstall } from './install.mjs'
import { listAgents, openOrFocusTab, resolveOrcaCli, sendToChatSession } from './orca-cli.mjs'
import { scanWorkspaceDocs } from './workspace-docs.mjs'

const SELECTED_TARGET_KEY = 'selectedTargetId'
const MAX_RECENT_DELIVERIES = 5

type InstallSuccess = {
  ok: true
  install: {
    root: string
    version: string | null
    dataDir: string
    workspace: string
    skillsDir: string | null
    cli: string
    launch: { command: string; args: string[]; env?: Record<string, string> }
    origin: string
  }
}

type InstallResult = InstallSuccess | { ok: false; reason: string }

type ProxyController = {
  ensureServer: () => Promise<{ origin: string; bridgeToken: string }>
  ensureAppUrl: () => Promise<{ origin: string; appUrl: string; bridgeToken: string } | null>
  open: (path: string, kind?: 'design' | 'design-system') => Promise<boolean>
  pushOpenDoc: (doc: Record<string, unknown>) => void
  pushHostContext: (ctx: Record<string, unknown>) => void
  getStatus: () => { origin: string | null; bridgeToken: string; companionRunning: boolean; sseClients: number }
  restartCompanion: () => Promise<{ origin: string; appUrl: string; bridgeToken: string } | null>
  dispose: () => void
}

export type WorkerDeps = {
  resolveInstallImpl: (config?: { workspace?: string }) => InstallResult
  createCompanionProxyImpl: (options: {
    launch: InstallSuccess['install']['launch']
    cli: string
    workspace: string
    onSendMessage: (payload: unknown) => Promise<unknown>
    onExternalOpen: (payload: unknown) => Promise<unknown>
    getHostContext: () => { theme?: 'light' | 'dark'; locale?: string }
  }) => ProxyController
  scanWorkspaceDocsImpl: (workspaceDir: string) => WorkspaceDoc[]
  resolveOrcaCliImpl: (options?: { configuredPath?: string }) => string | null
  listAgentsImpl: (cliPath: string, options?: { worktree?: string }) => Promise<AgentTarget[]>
  openOrFocusTabImpl: (
    cliPath: string,
    params: { url: string; urlPrefix?: string; split?: string; worktree?: string },
  ) => Promise<unknown>
  sendToChatSessionImpl: (
    cliPath: string,
    params: { sessionId: string; subject?: string; body: string },
  ) => Promise<unknown>
  writeBridgeStateImpl: typeof writeBridgeState
  readBridgeStateImpl: typeof readBridgeState
  clearBridgeStateImpl: typeof clearBridgeState
  resolvePluginMcpEntryImpl: typeof resolvePluginMcpEntry
  isTestEnv: () => boolean
}

const DEFAULT_DEPS: WorkerDeps = {
  resolveInstallImpl: resolveInstall as WorkerDeps['resolveInstallImpl'],
  createCompanionProxyImpl: createCompanionProxy as unknown as WorkerDeps['createCompanionProxyImpl'],
  scanWorkspaceDocsImpl: scanWorkspaceDocs,
  resolveOrcaCliImpl: resolveOrcaCli,
  listAgentsImpl: listAgents as WorkerDeps['listAgentsImpl'],
  openOrFocusTabImpl: openOrFocusTab,
  sendToChatSessionImpl: sendToChatSession,
  writeBridgeStateImpl: writeBridgeState,
  readBridgeStateImpl: readBridgeState,
  clearBridgeStateImpl: clearBridgeState,
  resolvePluginMcpEntryImpl: resolvePluginMcpEntry,
  isTestEnv: () => typeof globalThis.process !== 'undefined' && Boolean(globalThis.process.env?.NODE_TEST_CONTEXT),
}

/** 从 MineDesign `Send to chat` 载荷中提取纯文本。 */
export function extractFeedbackText(payload: unknown): string {
  if (typeof payload === 'string') return payload.trim()
  if (payload === null || typeof payload !== 'object') return ''

  const obj = payload as Record<string, unknown>
  if (Array.isArray(obj.content)) {
    const parts: string[] = []
    for (const block of obj.content) {
      if (block && typeof block === 'object') {
        const text = (block as Record<string, unknown>).text
        if (typeof text === 'string' && text.trim() !== '') {
          parts.push(text.trim())
        }
      }
    }
    if (parts.length > 0) return parts.join('\n\n')
  }

  for (const key of ['text', 'message']) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
  }
  return ''
}

function targetPriority(
  target: AgentTarget,
  focusedWorkspaceId: string | null,
  focusedDisplayName: string | null,
): number {
  let score = 0
  if (
    target.inFocusedWorkspace
    || (focusedWorkspaceId && target.worktreeId === focusedWorkspaceId)
    || (focusedDisplayName && target.workspace === focusedDisplayName)
  ) {
    score += 100
  }
  if (target.state === 'working' || target.state === 'waiting' || target.state === 'blocked') score += 20
  if (target.kind === 'chat') score += 10
  return score
}

/** 按「手动指定 → 最近触发 MCP 的 Agent → 聚焦工作区活跃 Agent → 最近会话」选择投递目标。 */
export function chooseDeliveryTarget(
  routing: {
    selectedTargetId?: string
    lastAutoTargetId?: string | null
    focusedWorkspaceId?: string | null
    focusedDisplayName?: string | null
  },
  targets: AgentTarget[],
): AgentTarget | null {
  if (targets.length === 0) return null

  const selected = routing.selectedTargetId
  if (typeof selected === 'string' && selected !== '' && selected !== 'auto') {
    const exact = targets.find((t) => t.id === selected)
    if (exact) return exact
  }

  if (typeof routing.lastAutoTargetId === 'string' && routing.lastAutoTargetId !== '') {
    const last = targets.find((t) => t.id === routing.lastAutoTargetId)
    if (last) return last
  }

  const ranked = [...targets].sort((a, b) => {
    const diff = targetPriority(b, routing.focusedWorkspaceId ?? null, routing.focusedDisplayName ?? null)
      - targetPriority(a, routing.focusedWorkspaceId ?? null, routing.focusedDisplayName ?? null)
    if (diff !== 0) return diff
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
  return ranked[0] ?? null
}

function shouldPersistBridgeFile(deps: WorkerDeps): boolean {
  if (deps.isTestEnv()) return false
  const proc = (globalThis as { process?: NodeJS.Process }).process
  if (!proc) return false
  if (proc.env?.ORCA_MINEDESIGN_BRIDGE_FILE) return true
  const versions = proc.versions as Record<string, string | undefined> | undefined
  if (versions?.electron) return true
  // 在纯 Node（如 `orca plugin check`）下若已有存活的桌面 Worker 桥文件，不覆盖它
  return deps.readBridgeStateImpl() === null
}

function shortPreview(text: string): string {
  const single = text.replace(/\s+/gu, ' ').trim()
  return single.length > 72 ? `${single.slice(0, 72)}…` : single
}

export function createWorkerRuntime(orca: OrcaWorkerApi, overrides: Partial<WorkerDeps> = {}) {
  const deps: WorkerDeps = { ...DEFAULT_DEPS, ...overrides }
  const disposables: { dispose(): void }[] = []

  let installResult: InstallResult = { ok: false, reason: 'Initializing MineDesign...' }
  let proxy: ProxyController | null = null
  let proxyKey = ''
  let appUrl: string | null = null
  let currentDoc: ActiveDocument | null = null
  let docs: WorkspaceDoc[] = []
  let targets: AgentTarget[] = []
  let selectedTargetId = 'auto'
  let lastAutoTargetId: string | null = null
  let focusedWorkspaceId: string | null = null
  let focusedDisplayName: string | null = null
  let focusedTerminals: { id: string; title?: string }[] = []
  let recentDeliveries: DeliveryRecord[] = []
  let lastError: string | undefined
  let persistedBridgePid: number | null = null

  let splitDirection = 'right'
  let autoOpenOnTool = true
  let configuredWorkspaceDir = ''
  let configuredOrcaCliPath = ''

  async function readSettings(): Promise<void> {
    try {
      const settings = await orca.settings.get()
      configuredWorkspaceDir = typeof settings.workspaceDir === 'string' ? settings.workspaceDir.trim() : ''
      splitDirection = typeof settings.splitDirection === 'string' && settings.splitDirection ? settings.splitDirection : 'right'
      autoOpenOnTool = typeof settings.autoOpenOnTool === 'boolean' ? settings.autoOpenOnTool : true
      configuredOrcaCliPath = typeof settings.orcaCliPath === 'string' ? settings.orcaCliPath.trim() : ''
    } catch {
      /* 使用默认值 */
    }
  }

  function orcaCliPath(): string | null {
    return deps.resolveOrcaCliImpl({ configuredPath: configuredOrcaCliPath })
  }

  async function updateStatusBar(): Promise<void> {
    if (!orca.host.has('statusBar.update')) return
    const status = proxy?.getStatus()
    let text = 'MineDesign'
    let tone: 'neutral' | 'accent' | 'success' | 'warning' = 'neutral'
    let tooltip = 'Open MineDesign in Split Browser'

    if (!installResult.ok) {
      text = 'MineDesign (Setup)'
      tone = 'warning'
      tooltip = installResult.reason
    } else if (status?.companionRunning) {
      text = status.sseClients > 0 ? 'MineDesign · Live' : 'MineDesign'
      tone = status.sseClients > 0 ? 'success' : 'accent'
      tooltip = currentDoc?.title ? `MineDesign: ${currentDoc.title}` : 'MineDesign Companion Running'
    }

    try {
      await orca.host.call('statusBar.update', {
        id: 'minedesign-status',
        text,
        icon: 'layers',
        tone,
        tooltip,
      })
    } catch {
      /* 无状态栏或检查环境下忽略 */
    }
  }

  async function refreshTargets(): Promise<void> {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      focusedWorkspaceId = ctx?.workspaceId ?? null
      focusedDisplayName = ctx?.displayName ?? null
      focusedTerminals = Array.isArray(ctx?.terminals) ? ctx.terminals : []
    } catch {
      /* 忽略能力或上下文缺失 */
    }

    const byId = new Map<string, AgentTarget>()
    const cli = orcaCliPath()
    if (cli) {
      try {
        const [allList, activeList] = await Promise.all([
          deps.listAgentsImpl(cli),
          deps.listAgentsImpl(cli, { worktree: 'active' }).catch(() => [] as AgentTarget[]),
        ])
        const activeIds = new Set(activeList.map((item) => item.id))
        for (const item of [...allList, ...activeList]) {
          const inFocusedWorkspace = activeIds.has(item.id)
            || (focusedDisplayName !== null && item.workspace === focusedDisplayName)
          const existing = byId.get(item.id)
          byId.set(item.id, {
            ...existing,
            ...item,
            inFocusedWorkspace: existing?.inFocusedWorkspace || inFocusedWorkspace,
          })
        }
      } catch {
        /* Orca CLI 不可用时继续合并 host agents.list */
      }
    }

    try {
      // `agents.list().sessionId` 是外部 Agent 自身的会话 ID（非 orcaSessionId），
      // 不可直接用于 `orca orchestration send`，因此这里只补充 terminal 目标。
      const res = await orca.host.call('agents.list')
      for (const item of res?.agents ?? []) {
        const termId = item.terminalId ?? null
        if (!termId) continue
        const id = `term:${termId}`
        const existing = byId.get(id)
        if (!existing) {
          byId.set(id, {
            id,
            kind: 'terminal',
            agent: item.agent ?? null,
            title: item.title || item.agent || termId,
            workspace: focusedDisplayName,
            worktreeId: focusedWorkspaceId,
            state: item.state,
            sessionId: null,
            terminalId: termId,
            updatedAt: item.stateStartedAt ?? null,
            inFocusedWorkspace: true,
          })
        } else {
          byId.set(id, { ...existing, inFocusedWorkspace: true })
        }
      }
    } catch {
      /* 忽略 */
    }

    // 兜底补充当前焦点工作区终端（即使尚未上报 agent 状态）
    for (const term of focusedTerminals) {
      const id = `term:${term.id}`
      const existing = byId.get(id)
      if (!existing) {
        byId.set(id, {
          id,
          kind: 'terminal',
          agent: null,
          title: term.title || term.id,
          workspace: focusedDisplayName,
          worktreeId: focusedWorkspaceId,
          state: 'waiting',
          sessionId: null,
          terminalId: term.id,
          updatedAt: null,
          inFocusedWorkspace: true,
        })
      } else {
        byId.set(id, { ...existing, inFocusedWorkspace: true })
      }
    }

    targets = [...byId.values()]
  }

  function truncateLabel(value: string, maxLen = 40): string {
    const clean = value.replace(/\s+/gu, ' ').trim()
    return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean
  }

  function buildState(): MineDesignState {
    const status = proxy?.getStatus()
    const resolvedTarget = chooseDeliveryTarget(
      { selectedTargetId, lastAutoTargetId, focusedWorkspaceId, focusedDisplayName },
      targets,
    )
    return {
      installed: installResult.ok,
      ...(installResult.ok ? {} : { installReason: installResult.reason }),
      version: installResult.ok ? installResult.install.version : null,
      workspace: installResult.ok ? installResult.install.workspace : null,
      cliPath: installResult.ok ? installResult.install.cli : null,
      orcaCliAvailable: Boolean(orcaCliPath()),
      companionRunning: status?.companionRunning ?? false,
      proxyOrigin: status?.origin ?? null,
      appUrl,
      sseClients: status?.sseClients ?? 0,
      currentDoc,
      docs,
      selectedTargetId,
      effectiveTarget: resolvedTarget
        ? { id: resolvedTarget.id, label: truncateLabel(resolvedTarget.title), kind: resolvedTarget.kind }
        : null,
      targets,
      recentDeliveries,
      ...(lastError ? { lastError } : {}),
    }
  }

  function broadcastState(): MineDesignState {
    const snapshot = buildState()
    orca.panels.post('mdn.state', snapshot)
    return snapshot
  }

  async function handleSendMessage(payload: unknown): Promise<{ isError: boolean; error?: { message: string } }> {
    const body = extractFeedbackText(payload)
    if (!body) {
      return { isError: true, error: { message: 'Feedback message is empty' } }
    }

    await refreshTargets()
    const target = chooseDeliveryTarget(
      { selectedTargetId, lastAutoTargetId, focusedWorkspaceId, focusedDisplayName },
      targets,
    )
    if (!target) {
      const msg = 'No active Orca agent or chat session found to receive feedback'
      lastError = msg
      recentDeliveries = [
        { at: Date.now(), targetId: selectedTargetId, targetLabel: 'Unresolved', ok: false, preview: shortPreview(body), error: msg },
        ...recentDeliveries,
      ].slice(0, MAX_RECENT_DELIVERIES)
      broadcastState()
      return { isError: true, error: { message: msg } }
    }

    try {
      if (target.kind === 'chat' && target.sessionId) {
        const cli = orcaCliPath()
        if (!cli) throw new Error('Orca CLI not found for chat delivery')
        const subject = currentDoc?.title ? `MineDesign: ${currentDoc.title}` : 'MineDesign Feedback'
        await deps.sendToChatSessionImpl(cli, { sessionId: target.sessionId, subject, body })
      } else if (target.terminalId) {
        await orca.host.call('terminal.sendText', { terminalId: target.terminalId, text: body, enter: true })
      } else {
        throw new Error(`Target ${target.id} has neither sessionId nor terminalId`)
      }

      lastError = undefined
      recentDeliveries = [
        { at: Date.now(), targetId: target.id, targetLabel: target.title, ok: true, preview: shortPreview(body) },
        ...recentDeliveries,
      ].slice(0, MAX_RECENT_DELIVERIES)
      void orca.host.call('notifications.show', {
        title: 'MineDesign',
        body: `Sent feedback to ${target.title}`,
      }).catch(() => {})
      broadcastState()
      return { isError: false }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      lastError = msg
      recentDeliveries = [
        { at: Date.now(), targetId: target.id, targetLabel: target.title, ok: false, preview: shortPreview(body), error: msg },
        ...recentDeliveries,
      ].slice(0, MAX_RECENT_DELIVERIES)
      broadcastState()
      return { isError: true, error: { message: msg } }
    }
  }

  async function handleExternalOpen(payload: unknown): Promise<{ ok: boolean; appUrl?: string | null; error?: string }> {
    const rec = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
    const caller = rec.caller && typeof rec.caller === 'object' ? (rec.caller as Record<string, unknown>) : null
    if (caller) {
      if (typeof caller.sessionId === 'string' && caller.sessionId !== '') {
        lastAutoTargetId = `chat:${caller.sessionId}`
      } else if (typeof caller.terminalHandle === 'string' && caller.terminalHandle !== '') {
        lastAutoTargetId = `term:${caller.terminalHandle}`
      }
    }

    if (!installResult.ok || !proxy) {
      return { ok: false, error: installResult.ok ? 'Proxy unavailable' : installResult.reason }
    }

    const rawDocs = Array.isArray(rec.documents) ? rec.documents : []
    const first = rawDocs.find((d) => d && typeof d === 'object' && typeof (d as Record<string, unknown>).path === 'string') as
      | Record<string, unknown>
      | undefined

    const nextDoc: ActiveDocument | null = first
      ? {
          path: String(first.path),
          kind: first.kind === 'design-system' ? 'design-system' : 'design',
          ...(typeof first.title === 'string' && first.title !== '' ? { title: first.title } : {}),
        }
      : null

    if (nextDoc) currentDoc = nextDoc

    const ensured = await proxy.ensureAppUrl()
    if (!ensured) {
      return { ok: false, error: 'Failed to start MineDesign companion app' }
    }
    appUrl = ensured.appUrl

    if (nextDoc) {
      await proxy.open(nextDoc.path, nextDoc.kind)
      proxy.pushOpenDoc({ ...first, ...nextDoc })
    }

    if (autoOpenOnTool) {
      const cli = orcaCliPath()
      if (cli) {
        try {
          await deps.openOrFocusTabImpl(cli, {
            url: ensured.appUrl,
            urlPrefix: ensured.origin,
            split: splitDirection,
          })
          lastError = undefined
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error)
        }
      }
    }

    docs = deps.scanWorkspaceDocsImpl(installResult.install.workspace)
    await refreshTargets()
    await updateStatusBar()
    broadcastState()
    return { ok: true, appUrl: ensured.appUrl }
  }

  async function ensureInstallAndProxy(): Promise<void> {
    installResult = deps.resolveInstallImpl(configuredWorkspaceDir ? { workspace: configuredWorkspaceDir } : {})
    if (!installResult.ok) {
      if (proxy) {
        proxy.dispose()
        proxy = null
        proxyKey = ''
      }
      if (persistedBridgePid !== null) {
        deps.clearBridgeStateImpl(persistedBridgePid)
        persistedBridgePid = null
      }
      appUrl = null
      docs = []
      return
    }

    const { install } = installResult
    docs = deps.scanWorkspaceDocsImpl(install.workspace)
    const nextKey = `${install.cli}::${install.workspace}`
    if (!proxy || proxyKey !== nextKey) {
      proxy?.dispose()
      appUrl = null
      proxyKey = nextKey
      proxy = deps.createCompanionProxyImpl({
        launch: install.launch,
        cli: install.cli,
        workspace: install.workspace,
        onSendMessage: handleSendMessage,
        onExternalOpen: handleExternalOpen,
        getHostContext: () => ({}),
      })
    }

    const srv = await proxy.ensureServer()
    if (shouldPersistBridgeFile(deps)) {
      const proc = (globalThis as { process?: NodeJS.Process }).process
      const pid = proc?.pid ?? 0
      if (pid > 0) {
        deps.writeBridgeStateImpl({
          pid,
          origin: srv.origin,
          bridgeToken: srv.bridgeToken,
          workspace: install.workspace,
          mcpEntry: deps.resolvePluginMcpEntryImpl(),
        })
        persistedBridgePid = pid
      }
    }
  }

  async function openInBrowser(doc?: { path?: string; kind?: 'design' | 'design-system'; title?: string }): Promise<MineDesignState> {
    lastError = undefined
    await ensureInstallAndProxy()
    if (!installResult.ok || !proxy) {
      lastError = installResult.ok ? 'MineDesign proxy unavailable' : installResult.reason
      await updateStatusBar()
      return broadcastState()
    }

    if (doc?.path) {
      currentDoc = {
        path: doc.path,
        kind: doc.kind === 'design-system' ? 'design-system' : 'design',
        ...(doc.title ? { title: doc.title } : {}),
      }
    }

    const ensured = await proxy.ensureAppUrl()
    if (!ensured) {
      lastError = 'Failed to start local MineDesign companion app'
      await updateStatusBar()
      return broadcastState()
    }
    appUrl = ensured.appUrl

    if (currentDoc) {
      await proxy.open(currentDoc.path, currentDoc.kind)
      proxy.pushOpenDoc(currentDoc)
    }

    const cli = orcaCliPath()
    if (!cli) {
      lastError = 'Orca CLI not found; open URL manually: ' + ensured.appUrl
    } else {
      try {
        await deps.openOrFocusTabImpl(cli, {
          url: ensured.appUrl,
          urlPrefix: ensured.origin,
          split: splitDirection,
        })
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
    }

    docs = deps.scanWorkspaceDocsImpl(installResult.install.workspace)
    await refreshTargets()
    await updateStatusBar()
    return broadcastState()
  }

  async function refreshAll(): Promise<MineDesignState> {
    lastError = undefined
    await readSettings()
    await ensureInstallAndProxy()
    await refreshTargets()
    await updateStatusBar()
    return broadcastState()
  }

  async function init(): Promise<void> {
    await readSettings()
    try {
      const storedTarget = await orca.storage.get(SELECTED_TARGET_KEY)
      if (typeof storedTarget === 'string' && storedTarget !== '') {
        selectedTargetId = storedTarget
      }
    } catch {
      /* 忽略 */
    }

    await ensureInstallAndProxy()
    await refreshTargets()
    await updateStatusBar()

    disposables.push(
      orca.panels.handle('mdn.getState', async () => {
        await refreshTargets()
        if (installResult.ok) docs = deps.scanWorkspaceDocsImpl(installResult.install.workspace)
        return buildState()
      }),
      orca.panels.handle('mdn.refresh', async () => refreshAll()),
      orca.panels.handle('mdn.openBrowser', async (input) => openInBrowser(input)),
      orca.panels.handle('mdn.setTarget', async ({ targetId }) => {
        selectedTargetId = targetId || 'auto'
        await orca.storage.set(SELECTED_TARGET_KEY, selectedTargetId).catch(() => {})
        await refreshTargets()
        return broadcastState()
      }),
      orca.panels.handle('mdn.restartCompanion', async () => {
        lastError = undefined
        await ensureInstallAndProxy()
        if (!proxy) {
          lastError = installResult.ok ? 'Proxy unavailable' : installResult.reason
          return broadcastState()
        }
        const restarted = await proxy.restartCompanion()
        appUrl = restarted?.appUrl ?? null
        if (!restarted) lastError = 'Failed to restart companion app'
        await updateStatusBar()
        return broadcastState()
      }),
      orca.commands.register('minedesign.openBrowser', async () => {
        const st = await openInBrowser()
        return st.appUrl ?? st.lastError ?? 'MineDesign unavailable'
      }),
      orca.commands.register('minedesign.refresh', async () => {
        await refreshAll()
        return 'MineDesign status refreshed'
      }),
      orca.commands.register('minedesign.restartCompanion', async () => {
        if (!proxy) return 'MineDesign is not installed'
        const restarted = await proxy.restartCompanion()
        appUrl = restarted?.appUrl ?? null
        await updateStatusBar()
        broadcastState()
        return restarted ? `Restarted: ${restarted.appUrl}` : 'Failed to restart companion'
      }),
      orca.events.on('workspace.changed', async () => {
        await refreshTargets()
        broadcastState()
      }),
      orca.events.on('agent.status.changed', async () => {
        await refreshTargets()
        broadcastState()
      }),
      orca.settings.onDidChange(async () => {
        await refreshAll()
      }),
    )

    broadcastState()
  }

  function dispose(): void {
    for (const d of disposables.splice(0)) {
      try {
        d.dispose()
      } catch {
        /* 忽略 */
      }
    }
    if (persistedBridgePid !== null) {
      deps.clearBridgeStateImpl(persistedBridgePid)
      persistedBridgePid = null
    }
    proxy?.dispose()
    proxy = null
    appUrl = null
  }

  return {
    init,
    dispose,
    handleSendMessage,
    handleExternalOpen,
    getState: buildState,
  }
}

let activeRuntime: ReturnType<typeof createWorkerRuntime> | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  activeRuntime?.dispose()
  const runtime = createWorkerRuntime(orca)
  activeRuntime = runtime
  await runtime.init()
}

export async function deactivate(): Promise<void> {
  activeRuntime?.dispose()
  activeRuntime = null
}
