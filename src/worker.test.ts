import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { chooseDeliveryTarget, createWorkerRuntime, extractFeedbackText } from './worker'
import type { AgentTarget } from './protocol'

test('extractFeedbackText handles MCP content blocks and plain payloads', () => {
  assert.equal(
    extractFeedbackText({ role: 'user', content: [{ type: 'text', text: 'Update hero spacing' }] }),
    'Update hero spacing',
  )
  assert.equal(extractFeedbackText({ text: 'Direct text' }), 'Direct text')
  assert.equal(extractFeedbackText({}), '')
})

test('chooseDeliveryTarget respects manual selection, lastAutoTargetId, and focused workspace', () => {
  const targets: AgentTarget[] = [
    {
      id: 'chat:c1',
      kind: 'chat',
      agent: 'antigravity',
      title: 'Chat 1',
      workspace: 'A',
      worktreeId: 'wt-1',
      state: 'done',
      sessionId: 'c1',
      terminalId: null,
      updatedAt: 100,
    },
    {
      id: 'term:t2',
      kind: 'terminal',
      agent: 'claude',
      title: 'Claude Term',
      workspace: 'B',
      worktreeId: 'wt-2',
      state: 'working',
      sessionId: null,
      terminalId: 't2',
      updatedAt: 200,
    },
  ]

  assert.equal(chooseDeliveryTarget({ selectedTargetId: 'term:t2' }, targets)?.id, 'term:t2')
  assert.equal(chooseDeliveryTarget({ selectedTargetId: 'auto', lastAutoTargetId: 'chat:c1' }, targets)?.id, 'chat:c1')
  assert.equal(chooseDeliveryTarget({ selectedTargetId: 'auto', focusedWorkspaceId: 'wt-1' }, targets)?.id, 'chat:c1')
  assert.equal(chooseDeliveryTarget({ selectedTargetId: 'auto', focusedWorkspaceId: 'wt-other' }, targets)?.id, 'term:t2')
})

test('mountWorker activates, serves panel requests, persists target, and stays refusal-free', async () => {
  const host = mockHost({
    settings: { workspaceDir: '/nonexistent/test-works', splitDirection: 'right', autoOpenOnTool: true },
    results: {
      'workspace.readContext': { workspaceId: 'wt-1', branch: 'main', displayName: 'OrcaMDN', terminals: [{ id: 't1', title: 'bash' }] },
      'agents.list': {
        agents: [
          { terminalId: 't1', title: 'Claude', agent: 'claude', state: 'waiting', stateStartedAt: 1 },
          // 无 terminalId 的 provider sessionId 不应被误当成 orcaSessionId
          { terminalId: null, title: 'antigravity', agent: 'antigravity', state: 'working', stateStartedAt: 2, sessionId: 'provider-only-conv-id' },
        ],
      },
    },
  })

  const worker = await mountWorker(main, { host })
  const state = await worker.request('mdn.getState')
  assert.equal(state.selectedTargetId, 'auto')
  assert.ok(state.targets.some((t) => t.id === 'term:t1'))
  assert.equal(state.targets.some((t) => t.id === 'chat:provider-only-conv-id'), false)

  const updated = await worker.request('mdn.setTarget', { targetId: 'term:t1' })
  assert.equal(updated.selectedTargetId, 'term:t1')
  assert.equal(host.data().storage.selectedTargetId, 'term:t1')
  assert.ok(worker.posts.some((p) => p.event === 'mdn.state'))
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('createWorkerRuntime routes Send to chat to chat session or terminal and mirrors external opens', async () => {
  const chatDeliveries: { sessionId: string; body: string }[] = []
  const openedTabs: { url: string; split?: string }[] = []
  const pushedDocs: Record<string, unknown>[] = []
  const hostCalls: { method: string; params: unknown }[] = []

  const fakeOrca = {
    api: { major: 1, minor: 10 },
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    hooks: { on: () => ({ dispose() {} }) },
    panels: { handle: () => ({ dispose() {} }), post: () => {} },
    storage: {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
      keys: async () => [],
      onDidChange: () => ({ dispose() {} }),
    },
    settings: {
      get: async () => ({ workspaceDir: '', splitDirection: 'right', autoOpenOnTool: true }),
      set: async () => {},
      onDidChange: () => ({ dispose() {} }),
    },
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    grantedCapabilities: ['workspace:read', 'agent:read', 'terminal:send', 'notifications:show', 'storage:own', 'settings:own'],
    log: () => {},
    host: {
      has: () => true,
      call: async (method: string, params?: unknown) => {
        hostCalls.push({ method, params })
        if (method === 'workspace.readContext') {
          return { workspaceId: 'identity:wt2:local:diff-id', branch: 'main', displayName: 'OrcaMDN', terminals: [{ id: 't1', title: 'Codex' }] }
        }
        if (method === 'agents.list') {
          return {
            agents: [
              { terminalId: 't1', title: 'Codex', agent: 'codex', state: 'waiting', stateStartedAt: 1 },
              { terminalId: null, title: 'antigravity', agent: 'antigravity', state: 'working', stateStartedAt: 99, sessionId: 'provider-conv-id' },
            ],
          }
        }
        return { ok: true, accepted: true, delivered: true }
      },
    },
  }

  const runtime = createWorkerRuntime(fakeOrca as never, {
    isTestEnv: () => true,
    resolveInstallImpl: () => ({
      ok: true,
      install: {
        root: '/tmp/mdn',
        version: '0.1.2',
        dataDir: '/tmp/.minedesign',
        workspace: '/tmp/works',
        skillsDir: null,
        cli: '/tmp/mdn/dist/cli.mjs',
        launch: { command: 'node', args: ['/tmp/mdn/dist/cli.mjs', 'mcp'] },
        origin: 'config',
      },
    }),
    createCompanionProxyImpl: () => ({
      ensureServer: async () => ({ origin: 'http://127.0.0.1:49999', bridgeToken: 'tok' }),
      ensureAppUrl: async () => ({ origin: 'http://127.0.0.1:49999', appUrl: 'http://127.0.0.1:49999/app/u/', bridgeToken: 'tok' }),
      open: async () => true,
      pushOpenDoc: (doc) => pushedDocs.push(doc),
      pushHostContext: () => {},
      getStatus: () => ({ origin: 'http://127.0.0.1:49999', bridgeToken: 'tok', companionRunning: true, sseClients: 1 }),
      restartCompanion: async () => ({ origin: 'http://127.0.0.1:49999', appUrl: 'http://127.0.0.1:49999/app/u/', bridgeToken: 'tok' }),
      dispose: () => {},
    }),
    scanWorkspaceDocsImpl: () => [
      { path: '/tmp/works/hero', kind: 'design', title: 'Hero Design', updatedAt: 10 },
    ],
    resolveOrcaCliImpl: () => '/Applications/Orca.app/Contents/Resources/bin/orca',
    listAgentsImpl: async (_cli, opts) => {
      const activeChat: AgentTarget = {
        id: 'chat:sess-99',
        kind: 'chat',
        agent: 'antigravity',
        title: 'Main Chat',
        workspace: 'OrcaMDN',
        worktreeId: 'repo::/tmp/OrcaMDN',
        state: 'waiting',
        sessionId: 'sess-99',
        terminalId: null,
        updatedAt: 20,
      }
      if (opts?.worktree === 'active') return [activeChat]
      return [
        {
          id: 'chat:other-ws',
          kind: 'chat',
          agent: 'antigravity',
          title: 'Other Chat',
          workspace: 'Other',
          worktreeId: 'repo::/tmp/Other',
          state: 'working',
          sessionId: 'other-ws',
          terminalId: null,
          updatedAt: 50,
        },
        activeChat,
      ]
    },
    openOrFocusTabImpl: async (_cli, params) => {
      openedTabs.push({ url: params.url, split: params.split })
      return { action: 'created' }
    },
    sendToChatSessionImpl: async (_cli, params) => {
      chatDeliveries.push({ sessionId: params.sessionId, body: params.body })
      return { ok: true }
    },
  })

  await runtime.init()
  const initialState = runtime.getState()
  assert.equal(initialState.targets.some((t) => t.id === 'chat:provider-conv-id'), false)
  assert.equal(initialState.effectiveTarget?.id, 'chat:sess-99')

  const openRes = await runtime.handleExternalOpen({
    toolName: 'minedesign_open_document',
    documents: [{ path: '/tmp/works/hero', kind: 'design', title: 'Hero Design' }],
    caller: { sessionId: 'sess-99' },
  })
  assert.equal(openRes.ok, true)
  assert.equal(pushedDocs.length, 1)
  assert.equal(openedTabs.length, 1)

  const sendRes = await runtime.handleSendMessage({
    role: 'user',
    content: [{ type: 'text', text: 'Make CTA larger' }],
  })
  assert.equal(sendRes.isError, false)
  assert.deepEqual(chatDeliveries, [{ sessionId: 'sess-99', body: 'Make CTA larger' }])

  // 若列表只剩终端，降级走 terminal.sendText
  const terminalOnlyResult = await (async () => {
    const tRuntime = createWorkerRuntime(fakeOrca as never, {
      isTestEnv: () => true,
      resolveInstallImpl: () => ({
        ok: true,
        install: {
          root: '/tmp/mdn',
          version: '0.1.2',
          dataDir: '/tmp/.minedesign',
          workspace: '/tmp/works',
          skillsDir: null,
          cli: '/tmp/mdn/dist/cli.mjs',
          launch: { command: 'node', args: ['/tmp/mdn/dist/cli.mjs', 'mcp'] },
          origin: 'config',
        },
      }),
      createCompanionProxyImpl: () => ({
        ensureServer: async () => ({ origin: 'http://127.0.0.1:49999', bridgeToken: 'tok' }),
        ensureAppUrl: async () => ({ origin: 'http://127.0.0.1:49999', appUrl: 'http://127.0.0.1:49999/app/u/', bridgeToken: 'tok' }),
        open: async () => true,
        pushOpenDoc: () => {},
        pushHostContext: () => {},
        getStatus: () => ({ origin: 'http://127.0.0.1:49999', bridgeToken: 'tok', companionRunning: true, sseClients: 1 }),
        restartCompanion: async () => null,
        dispose: () => {},
      }),
      scanWorkspaceDocsImpl: () => [],
      resolveOrcaCliImpl: () => null,
      listAgentsImpl: async () => [],
    })
    await tRuntime.init()
    const res = await tRuntime.handleSendMessage({ text: 'Fix navbar' })
    tRuntime.dispose()
    return res
  })()

  assert.equal(terminalOnlyResult.isError, false)
  assert.ok(hostCalls.some((c) => c.method === 'terminal.sendText'))

  runtime.dispose()
})
