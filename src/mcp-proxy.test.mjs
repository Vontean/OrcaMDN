import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  clearBridgeState,
  getBridgeStatePath,
  readBridgeState,
  writeBridgeState,
} from './bridge-state.mjs'
import { createCompanionProxy, patchOrcaCompanionHtml } from './companion-proxy.mjs'
import { resolveInstall } from './install.mjs'
import { adaptTool, createMcpProxy, documentsOf, INSTRUCTIONS } from './mcp-proxy.mjs'
import { openOrFocusTab, resolveOrcaCli, sendToChatSession } from './orca-cli.mjs'
import { enrichMineDesignResult } from './projection.mjs'
import { scanWorkspaceDocs } from './workspace-docs.mjs'

function makeTempDir(prefix = 'orca-mdn-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('resolveInstall reads .mcp.json and install.json without writing anything', () => {
  const dir = makeTempDir()
  try {
    const dataDir = join(dir, 'minedesign-home')
    const pkgDir = join(dir, 'pkg')
    const workDir = join(dir, 'works')
    mkdirSync(join(dataDir, 'marketplace', 'plugins', 'minedesign'), { recursive: true })
    mkdirSync(join(pkgDir, 'dist'), { recursive: true })
    mkdirSync(workDir, { recursive: true })

    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@vontean/minedesign', version: '0.1.2' }))
    writeFileSync(join(pkgDir, 'dist', 'cli.mjs'), 'console.log("ok")\n')
    writeFileSync(join(dataDir, 'install.json'), JSON.stringify({ workspace: workDir }))
    writeFileSync(
      join(dataDir, 'marketplace', 'plugins', 'minedesign', '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          minedesign: {
            command: '/nonexistent/old/node',
            args: [join(pkgDir, 'dist', 'cli.mjs'), 'mcp', '--workspace', '/stale/dir'],
          },
        },
      }),
    )

    const res = resolveInstall({ dataDir })
    assert.equal(res.ok, true)
    assert.equal(res.install.version, '0.1.2')
    assert.equal(res.install.workspace, workDir)
    assert.equal(res.install.origin, 'mcp-json')
    assert.equal(res.install.launch.args[0], res.install.cli)
    assert.equal(res.install.launch.args.at(-1), workDir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveInstall returns ok:false when MineDesign is absent', () => {
  const dir = makeTempDir()
  const prevCli = process.env.MINEDESIGN_CLI
  const prevPath = process.env.PATH
  try {
    delete process.env.MINEDESIGN_CLI
    process.env.PATH = ''
    const res = resolveInstall({ dataDir: join(dir, 'missing') })
    assert.equal(res.ok, false)
    assert.match(res.reason, /MineDesign not found/)
  } finally {
    if (prevCli !== undefined) process.env.MINEDESIGN_CLI = prevCli
    if (prevPath !== undefined) process.env.PATH = prevPath
    rmSync(dir, { recursive: true, force: true })
  }
})

test('enrichMineDesignResult projects URL/id and clips large payloads under 4 KiB', () => {
  const openRes = enrichMineDesignResult({
    name: 'mcp__minedesign__minedesign_open_document',
    result: {
      value: {
        structuredContent: {
          document: { id: 'doc-1', title: 'Landing', editorUrl: 'http://127.0.0.1:4000/design/abc' },
        },
      },
    },
  })
  assert.ok(openRes && openRes.length === 1)
  assert.match(openRes[0].text, /Landing/)
  assert.match(openRes[0].text, /doc-1/)
  assert.match(openRes[0].text, /http:\/\/127\.0\.0\.1:4000\/design\/abc/)

  const huge = Array.from({ length: 200 }, (_, i) => ({ id: `note-${i}`, text: '这是一段很长的中文设计标注'.repeat(4) }))
  const clipped = enrichMineDesignResult({
    name: 'mcp__minedesign__minedesign_annotations',
    result: { value: { structuredContent: { annotations: huge } } },
  })
  assert.ok(clipped && Buffer.byteLength(clipped[0].text, 'utf8') <= 4096)
  assert.match(clipped[0].text, /已截断/)
})

test('patchOrcaCompanionHtml injects same-origin sendMessage and EventSource hooks', () => {
  const sampleHtml = `<!doctype html><html><body><script>
async function initialize() {
  if (window.parent !== window) {
    app = new i({ name: "MineDesign", version: "0.1.2" });
    await app.connect();
  } else $("send").disabled = true;
  client = createServiceClient({ app, apiBase: config2.api });
  applyLocale();
}
</script></body></html>`

  const patched = patchOrcaCompanionHtml(sampleHtml, {
    bridgeToken: 'tok123',
    initialTheme: 'dark',
    initialLocale: 'zh-CN',
  })
  assert.ok(patched.includes('if (false)'))
  assert.ok(patched.includes('} else {}'))
  assert.ok(patched.includes('createServiceClient({ app: null, apiBase: config2.api })'))
  assert.ok(patched.includes('/__orca/" + __orcaToken + "/send-message'))
  assert.ok(patched.includes('new EventSource("/__orca/" + __orcaToken + "/events")'))
  assert.ok(patched.includes('"theme":"dark"'))
})

test('companionProxy serves health, send-message, open, SSE push and upstream HTML patching', async () => {
  const upstreamServer = http.createServer((req, res) => {
    if (req.url === '/app/up123/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Frame-Options': 'DENY',
      })
      res.end(
        'if (window.parent !== window) {} else $("send").disabled = true; client = createServiceClient({ app, apiBase: config2.api });',
      )
      return
    }
    res.writeHead(404)
    res.end('nope')
  })
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve))
  const upAddr = upstreamServer.address()
  const upstreamUrl = `http://127.0.0.1:${upAddr.port}/app/up123/`

  const sentMessages = []
  const openedEvents = []
  const openedOnCompanion = []

  const proxy = createCompanionProxy({
    launch: { command: process.execPath, args: [] },
    cli: '/tmp/cli.mjs',
    workspace: '/tmp/works',
    onSendMessage: async (payload) => {
      sentMessages.push(payload)
      return { isError: false }
    },
    onExternalOpen: async (payload) => {
      openedEvents.push(payload)
      return { ok: true, appUrl: upstreamUrl }
    },
    getHostContext: () => ({ theme: 'light', locale: 'zh-CN' }),
    createCompanionImpl: () => ({
      appUrl: () => upstreamUrl,
      isRunning: () => true,
      ensureUrl: async () => upstreamUrl,
      open: async (path, kind) => {
        openedOnCompanion.push({ path, kind })
        return true
      },
      dispose() {},
    }),
  })

  try {
    const srv = await proxy.ensureServer()
    const healthRes = await fetch(`${srv.origin}/__orca/${srv.bridgeToken}/health`)
    assert.equal(healthRes.status, 200)
    assert.equal((await healthRes.json()).ok, true)

    const badTokenRes = await fetch(`${srv.origin}/__orca/invalid/health`)
    assert.equal(badTokenRes.status, 404)

    const sendRes = await fetch(`${srv.origin}/__orca/${srv.bridgeToken}/send-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: [{ type: 'text', text: 'Fix spacing' }] }),
    })
    assert.equal(sendRes.status, 200)
    assert.deepEqual(await sendRes.json(), { isError: false })
    assert.equal(sentMessages.length, 1)

    const openRes = await fetch(`${srv.origin}/__orca/${srv.bridgeToken}/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'minedesign_open_document', documents: [{ path: '/tmp/a', kind: 'design' }] }),
    })
    assert.equal(openRes.status, 200)
    assert.equal(openedEvents.length, 1)

    // 验证上游 HTML 透传修补及去掉 x-frame-options
    const appRes = await proxy.ensureAppUrl()
    const pageRes = await fetch(appRes.appUrl)
    assert.equal(pageRes.status, 200)
    assert.equal(pageRes.headers.get('x-frame-options'), null)
    const html = await pageRes.text()
    assert.ok(html.includes(srv.bridgeToken))

    // 验证 SSE 接收 open-doc 事件
    const ssePromise = new Promise((resolve, reject) => {
      const req = http.get(`${srv.origin}/__orca/${srv.bridgeToken}/events`, (res) => {
        let buf = ''
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          if (buf.includes('event: open-doc')) {
            req.destroy()
            resolve(buf)
          }
        })
        setTimeout(() => proxy.pushOpenDoc({ path: '/tmp/demo', kind: 'design', title: 'Demo' }), 40)
      })
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err)
      })
    })
    const sseData = await ssePromise
    assert.match(sseData, /"path":"\/tmp\/demo"/)
  } finally {
    proxy.dispose()
    upstreamServer.close()
  }
})

test('createMcpProxy rewrites initialize, tools/list visibility, and tools/call projection + onOpen', async () => {
  const sentToClient = []
  const sentToServer = []
  const openCalls = []

  const proxy = createMcpProxy({
    toClient: (line) => sentToClient.push(JSON.parse(line)),
    toServer: (line) => sentToServer.push(JSON.parse(line)),
    onOpen: async (evt) => {
      openCalls.push(evt)
      return { note: '已在 Orca 打开' }
    },
  })

  proxy.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }))
  proxy.fromClient(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }))
  proxy.fromClient(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'minedesign_open_document', arguments: { path: '/tmp/w', kind: 'design' } },
    }),
  )
  assert.equal(sentToServer.length, 3)

  proxy.fromServer(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { instructions: 'Upstream' } }))
  proxy.fromServer(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      result: {
        tools: [
          { name: 'minedesign_annotations', _meta: { ui: { visibility: ['app'] } } },
          { name: 'design_check', _meta: {} },
        ],
      },
    }),
  )
  proxy.fromServer(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      result: {
        content: [{ type: 'text', text: 'Opened' }],
        structuredContent: {
          document: { id: 'd1', path: '/tmp/w', kind: 'design', title: 'W', editorUrl: 'http://127.0.0.1:9/design/x' },
        },
      },
    }),
  )

  await proxy.idle()
  assert.equal(sentToClient.length, 3)
  assert.ok(sentToClient[0].result.instructions.includes(INSTRUCTIONS))
  assert.deepEqual(sentToClient[1].result.tools[0]._meta.ui.visibility, ['app', 'model'])
  assert.equal(openCalls.length, 1)
  assert.equal(openCalls[0].documents[0].path, '/tmp/w')
  assert.ok(sentToClient[2].result.content.some((b) => b.text.includes('已在 Orca 打开')))
  assert.deepEqual(documentsOf({ document: { path: '/tmp/x', kind: 'design-system' } }), [
    { path: '/tmp/x', kind: 'design-system' },
  ])
  assert.ok(adaptTool({ name: 'minedesign_events', _meta: { ui: { visibility: ['app'] } } })._meta.ui.visibility.includes('model'))
})

test('scanWorkspaceDocs finds nested design and design-system folders while skipping hidden dirs', () => {
  const dir = makeTempDir()
  try {
    mkdirSync(join(dir, 'app-one'), { recursive: true })
    writeFileSync(join(dir, 'app-one', 'canvas.json'), JSON.stringify({ title: 'App One' }))

    mkdirSync(join(dir, 'suite', 'system'), { recursive: true })
    writeFileSync(join(dir, 'suite', 'system', 'design-system.json'), JSON.stringify({ name: 'Suite DS' }))

    mkdirSync(join(dir, '.hidden'), { recursive: true })
    writeFileSync(join(dir, '.hidden', 'canvas.json'), JSON.stringify({ title: 'Hidden' }))

    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'pkg', 'canvas.json'), JSON.stringify({ title: 'Ignored' }))

    const docs = scanWorkspaceDocs(dir)
    assert.equal(docs.length, 2)
    assert.ok(docs.some((d) => d.kind === 'design' && d.title === 'App One'))
    assert.ok(docs.some((d) => d.kind === 'design-system' && d.title === 'Suite DS'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bridge-state writes, validates live pid, ignores dead pid, and clears conditionally', () => {
  const dir = makeTempDir()
  const prev = process.env.ORCA_MINEDESIGN_BRIDGE_FILE
  try {
    const file = join(dir, 'bridge.json')
    process.env.ORCA_MINEDESIGN_BRIDGE_FILE = file
    assert.equal(getBridgeStatePath(), file)

    writeBridgeState({
      pid: process.pid,
      origin: 'http://127.0.0.1:45555',
      bridgeToken: 'abc',
      workspace: '/tmp/works',
      mcpEntry: '/tmp/bin/mdn-mcp.mjs',
    })
    const active = readBridgeState()
    assert.ok(active)
    assert.equal(active.pid, process.pid)
    assert.equal(active.mcpEntry, '/tmp/bin/mdn-mcp.mjs')

    clearBridgeState(process.pid + 999999)
    assert.ok(readBridgeState() !== null)

    clearBridgeState(process.pid)
    assert.equal(readBridgeState(), null)

    // 写入一个已退出的高 PID
    writeFileSync(
      file,
      JSON.stringify({ pid: 999999, origin: 'http://127.0.0.1:45555', bridgeToken: 'abc' }),
    )
    assert.equal(readBridgeState(), null)
  } finally {
    if (prev === undefined) delete process.env.ORCA_MINEDESIGN_BRIDGE_FILE
    else process.env.ORCA_MINEDESIGN_BRIDGE_FILE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('orca-cli resolves paths, reuses existing browser tabs, and sends chat messages via body-file', async () => {
  const existing = new Set(['/Applications/Orca.app/Contents/Resources/bin/orca', '/usr/bin/orca'])
  assert.equal(
    resolveOrcaCli({
      execPath: '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper',
      env: {},
      isFile: (p) => existing.has(p),
      platform: 'darwin',
    }),
    '/Applications/Orca.app/Contents/Resources/bin/orca',
  )
  assert.equal(
    resolveOrcaCli({
      execPath: '/opt/node/bin/node',
      env: { PATH: '/usr/bin' },
      isFile: (p) => existing.has(p),
      platform: 'linux',
    }),
    null,
  )

  const calls = []
  const mockExecFile = (cmd, args, _opts, cb) => {
    calls.push({ cmd, args })
    if (args[0] === 'tab' && args[1] === 'list') {
      cb(null, JSON.stringify({ ok: true, result: { tabs: [{ browserPageId: 'page-7', url: 'http://127.0.0.1:5000/app/tok/' }] } }), '')
      return
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const idx = args.indexOf('--body-file')
      assert.ok(idx > 0)
      assert.equal(readFileSync(args[idx + 1], 'utf8'), 'Hello from canvas')
    }
    cb(null, JSON.stringify({ ok: true, result: { switched: true, browserPageId: 'page-8' } }), '')
  }

  const switched = await openOrFocusTab(
    '/orca',
    { url: 'http://127.0.0.1:5000/app/tok/', urlPrefix: 'http://127.0.0.1:5000' },
    { execFileImpl: mockExecFile },
  )
  assert.equal(switched.action, 'switched')
  assert.equal(switched.tabId, 'page-7')

  const created = await openOrFocusTab(
    '/orca',
    { url: 'http://127.0.0.1:6000/app/tok/', urlPrefix: 'http://127.0.0.1:6000', split: 'right' },
    { execFileImpl: mockExecFile },
  )
  assert.equal(created.action, 'created')
  assert.equal(created.tabId, 'page-8')

  await sendToChatSession('/orca', { sessionId: 'sess-1', body: 'Hello from canvas' }, { execFileImpl: mockExecFile })
  assert.ok(calls.some((c) => c.args.includes('orca_session_id:sess-1')))
})

test('orca-plugin.json mcpServers bootstrapper resolves bridge mcpEntry when launched from an arbitrary workspace cwd', () => {
  const dir = makeTempDir()
  try {
    const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
    const server = manifest.contributes.mcpServers[0]
    assert.equal(server.command, 'node')

    const stubEntry = join(dir, 'stub-mcp.mjs')
    const markerFile = join(dir, 'launched.txt')
    writeFileSync(
      stubEntry,
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(markerFile)}, process.cwd())\n`,
    )

    const bridgeFile = join(dir, 'bridge.json')
    writeFileSync(
      bridgeFile,
      JSON.stringify({ pid: process.pid, origin: 'http://127.0.0.1:41234', bridgeToken: 't', mcpEntry: stubEntry }),
    )

    const res = spawnSync(process.execPath, server.args, {
      cwd: tmpdir(),
      env: { ...process.env, ORCA_MINEDESIGN_BRIDGE_FILE: bridgeFile },
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, res.stderr)
    assert.ok(readFileSync(markerFile, 'utf8').length > 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// 防止测试中引用 EventEmitter 时未用警告（确保 Node 版本兼容）
assert.ok(EventEmitter)
