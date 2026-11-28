import { defineCheck } from 'orca/testing'
import type { MineDesignState } from './protocol.ts'

const readyState: MineDesignState = {
  installed: true,
  version: '0.1.2',
  workspace: '/Users/demo/MineDesign',
  cliPath: '/usr/local/lib/node_modules/@vontean/minedesign/dist/cli.mjs',
  orcaCliAvailable: true,
  companionRunning: true,
  proxyOrigin: 'http://127.0.0.1:49200',
  appUrl: 'http://127.0.0.1:49200/app/demo/',
  sseClients: 1,
  currentDoc: {
    path: '/Users/demo/MineDesign/aireal-ai',
    kind: 'design',
    title: 'Aireal AI Landing',
  },
  docs: [
    {
      path: '/Users/demo/MineDesign/aireal-ai',
      kind: 'design',
      title: 'Aireal AI Landing',
      updatedAt: 1795880000000,
    },
    {
      path: '/Users/demo/MineDesign/bba-components',
      kind: 'design-system',
      title: 'BBA Design System',
      updatedAt: 1795870000000,
    },
  ],
  selectedTargetId: 'auto',
  effectiveTarget: { id: 'chat:sess-1', label: 'OrcaMDN Chat', kind: 'chat' },
  targets: [
    {
      id: 'chat:sess-1',
      kind: 'chat',
      agent: 'antigravity',
      title: 'OrcaMDN Chat',
      workspace: 'OrcaMDN',
      worktreeId: 'wt-1',
      state: 'waiting',
      sessionId: 'sess-1',
      terminalId: null,
      updatedAt: 1795880000000,
    },
  ],
  recentDeliveries: [
    {
      at: 1795880000000,
      targetId: 'chat:sess-1',
      targetLabel: 'OrcaMDN Chat',
      ok: true,
      preview: 'Update hero button contrast',
    },
  ],
}

const idleState: MineDesignState = {
  ...readyState,
  companionRunning: false,
  appUrl: null,
  sseClients: 0,
  currentDoc: null,
  recentDeliveries: [],
}

const notInstalledState: MineDesignState = {
  installed: false,
  installReason: 'MineDesign not found on this machine.',
  version: null,
  workspace: null,
  cliPath: null,
  orcaCliAvailable: true,
  companionRunning: false,
  proxyOrigin: null,
  appUrl: null,
  sseClients: 0,
  currentDoc: null,
  docs: [],
  selectedTargetId: 'auto',
  effectiveTarget: null,
  targets: [],
  recentDeliveries: [],
}

const emptyWorkspaceState: MineDesignState = {
  ...idleState,
  docs: [],
}

function stubRequests(initial: MineDesignState) {
  let state = initial
  return {
    'mdn.getState': () => state,
    'mdn.refresh': () => state,
    'mdn.openBrowser': (input?: { path?: string; kind?: 'design' | 'design-system'; title?: string }) => {
      state = {
        ...state,
        companionRunning: true,
        sseClients: 1,
        currentDoc: input?.path
          ? { path: input.path, kind: input.kind ?? 'design', title: input.title }
          : state.currentDoc,
      }
      return state
    },
    'mdn.setTarget': ({ targetId }: { targetId: string }) => {
      state = { ...state, selectedTargetId: targetId }
      return state
    },
    'mdn.restartCompanion': () => state,
  }
}

export default defineCheck({
  ready: { requests: stubRequests(readyState) },
  idle: { requests: stubRequests(idleState) },
  notInstalled: { requests: stubRequests(notInstalledState) },
  emptyWorkspace: { requests: stubRequests(emptyWorkspaceState) },
})
