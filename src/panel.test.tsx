import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import type { MineDesignState } from './protocol'

let view: TestPanel | undefined
afterEach(async () => {
  await view?.unmount()
  view = undefined
})

const sampleState: MineDesignState = {
  installed: true,
  version: '0.1.2',
  workspace: '/Users/demo/MineDesign',
  cliPath: '/usr/local/lib/node_modules/@vontean/minedesign/dist/cli.mjs',
  orcaCliAvailable: true,
  companionRunning: true,
  proxyOrigin: 'http://127.0.0.1:48000',
  appUrl: 'http://127.0.0.1:48000/app/abc/',
  sseClients: 1,
  currentDoc: null,
  docs: [
    {
      path: '/Users/demo/MineDesign/landing',
      kind: 'design',
      title: 'Landing Page',
      updatedAt: 1795880000000,
    },
    {
      path: '/Users/demo/MineDesign/tokens',
      kind: 'design-system',
      title: 'Core Tokens',
      updatedAt: 1795870000000,
    },
  ],
  selectedTargetId: 'auto',
  effectiveTarget: { id: 'chat:c1', label: 'OrcaMDN Chat', kind: 'chat' },
  targets: [
    {
      id: 'chat:c1',
      kind: 'chat',
      agent: 'antigravity',
      title: 'OrcaMDN Chat',
      workspace: 'OrcaMDN',
      worktreeId: 'wt-1',
      state: 'waiting',
      sessionId: 'c1',
      terminalId: null,
      updatedAt: 1795880000000,
    },
  ],
  recentDeliveries: [],
}

test('renders works, opens split browser for a work, updates target, and handles not-installed posts', async () => {
  const openedDocs: unknown[] = []
  const selectedTargets: string[] = []
  let state = structuredClone(sampleState)

  const host = mockHost({
    requests: {
      'mdn.getState': () => state,
      'mdn.refresh': () => state,
      'mdn.openBrowser': (input?: { path?: string; kind?: 'design' | 'design-system'; title?: string }) => {
        openedDocs.push(input ?? null)
        if (input?.path) {
          state = { ...state, currentDoc: { path: input.path, kind: input.kind ?? 'design', title: input.title } }
        }
        return state
      },
      'mdn.setTarget': ({ targetId }: { targetId: string }) => {
        selectedTargets.push(targetId)
        state = { ...state, selectedTargetId: targetId }
        return state
      },
      'mdn.restartCompanion': () => state,
    },
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Live' }))
  assert.ok(view.find({ text: /Landing Page/ }))
  assert.ok(view.find({ text: /Core Tokens/ }))

  await view.press({ text: /Landing Page/ })
  assert.deepEqual(openedDocs, [
    { path: '/Users/demo/MineDesign/landing', kind: 'design', title: 'Landing Page' },
  ])

  await view.select({ label: 'Send to chat target' }, 'chat:c1')
  assert.deepEqual(selectedTargets, ['chat:c1'])

  await view.post('mdn.state', {
    ...state,
    installed: false,
    installReason: 'MineDesign missing',
    docs: [],
  })
  assert.ok(view.find({ text: /Local MineDesign not found/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
