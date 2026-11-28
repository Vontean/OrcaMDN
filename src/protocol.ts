// Panel <-> Worker shared contract for OrcaMDN.
export {}

export type WorkspaceDoc = {
  path: string
  kind: 'design' | 'design-system'
  title: string
  updatedAt: number
}

export type AgentTarget = {
  id: string
  kind: 'chat' | 'terminal'
  agent: string | null
  title: string
  workspace: string | null
  worktreeId: string | null
  state: string
  sessionId: string | null
  terminalId: string | null
  updatedAt: number | null
  inFocusedWorkspace?: boolean
}

export type DeliveryRecord = {
  at: number
  targetId: string
  targetLabel: string
  ok: boolean
  preview: string
  error?: string
}

export type ActiveDocument = {
  path: string
  kind: 'design' | 'design-system'
  title?: string
}

export type MineDesignState = {
  installed: boolean
  installReason?: string
  version: string | null
  workspace: string | null
  cliPath: string | null
  orcaCliAvailable: boolean
  companionRunning: boolean
  proxyOrigin: string | null
  appUrl: string | null
  sseClients: number
  currentDoc: ActiveDocument | null
  docs: WorkspaceDoc[]
  selectedTargetId: string
  effectiveTarget: { id: string; label: string; kind: 'chat' | 'terminal' } | null
  targets: AgentTarget[]
  recentDeliveries: DeliveryRecord[]
  lastError?: string
}

declare module 'orca' {
  interface PluginRequests {
    'mdn.getState': { output: MineDesignState }
    'mdn.refresh': { output: MineDesignState }
    'mdn.openBrowser': {
      input?: { path?: string; kind?: 'design' | 'design-system'; title?: string }
      output: MineDesignState
    }
    'mdn.setTarget': { input: { targetId: string }; output: MineDesignState }
    'mdn.restartCompanion': { output: MineDesignState }
  }

  interface PluginPanelEvents {
    'mdn.state': MineDesignState
  }
}
