# OrcaMDN · MineDesign for Orca

将本机已安装的 **MineDesign**（`@vontean/minedesign`）接入 **Orca**（`>= 1.4.276`）：由 Orca 插件统一把 MineDesign MCP 工具分发给所有 Agent，在 **Orca 内置浏览器右侧分屏** 中完整渲染画板，并把画板里的 **`Send to chat`** 原生回传给当前 Orca Chat 或终端 Agent。

## 架构概览

```mermaid
flowchart LR
  Agents["Orca 多种 Agent (Antigravity / Claude / Codex)"] <-->|"stdio MCP (contributes.mcpServers)"| McpProxy["bin/mdn-mcp.mjs (只读发现 & 结果投影)"]
  McpProxy <-->|"工具调用 & 文件检查"| MDN["本机 MineDesign (mdn mcp)"]
  McpProxy -->|"POST /__orca/<token>/open"| Worker["Orca 插件 Worker (src/worker.ts)"]
  Worker -->|"懒启动 & 反代 (127.0.0.1)"| Proxy["src/companion-proxy.mjs + MineDesign 伴生应用"]
  Worker -->|"tab create/switch --split right"| Browser["Orca 内置浏览器分屏"]
  Proxy -->|"HTML / SSE / 评论 / 原型"| Browser
  Browser -->|"Send to chat -> POST /send-message"| Worker
  Worker -->|"orchestration send / terminal.sendText"| Agents
  Panel["右侧栏控制面板 (src/panel.tsx)"] <-->|"plugin.request / mdn.state"| Worker
```

## 前置条件

- **Orca Desktop** `>= 1.4.276`
- **Node.js** `>= 20`（MineDesign 本体要求 `>= 22.18`）
- 本机已安装 MineDesign：

```bash
npx @vontean/minedesign plugin install
```

## 核心特性

1. **一次配置，全 Agent 共享**：通过 Orca `contributes.mcpServers` 注入 `minedesign` MCP 服务，Orca 启动的 Antigravity、Claude Code、Codex 等 Agent 均可直接调用 15 个 MineDesign 工具。
2. **右侧分屏满血画板**：调用 `minedesign_open_document` / `minedesign_open` 或在右侧栏控制面板点击作品时，自动在 Orca 内置浏览器分屏打开或复用已打开的标签页，并通过 SSE 实时切换作品，避开无网络面板沙箱限制。
3. **`Send to chat` 双向回传**：在画板点击 **Send to chat** 后，经反代同源桥把批注/反馈送回选定或自动匹配的 Orca Chat（`orca orchestration send`）或终端 Agent（`terminal.sendText`）。
4. **右侧栏控制面板与状态栏**：查看运行状态、一键在分屏打开/切回 MineDesign、重启伴生服务、切换回传目标、快速打开 `~/MineDesign` 中的设计稿与设计系统。

## 开发与校验

```bash
# 校验清单与查看权限清单
orca plugin validate . --json
orca plugin inspect . --json

# 运行 Node 模块单元测试
node --test src/*.test.mjs

# 运行 Orca 官方插件测试与面板场景静态检查
orca plugin test . --json
orca plugin check . --json

# 渲染预览截图
orca plugin shot . --scenario ready --out .orca/shots/ready.png --json

# 本地开发加载（首次会返回权限列表及 --approve 指纹，确认后按提示授权）
orca plugin dev load . --json
```

## 设置项（Settings → Plugins → MineDesign）

| 设置键 | 默认值 | 说明 |
| --- | --- | --- |
| `workspaceDir` | `""` | 覆盖本地 MineDesign 作品目录；留空时按 `~/.minedesign/install.json` 或 `~/MineDesign` 读取 |
| `splitDirection` | `"right"` | 内置浏览器分屏方向（`right` / `left` / `down` / `up`） |
| `autoOpenOnTool` | `true` | Agent 调用打开类 MCP 工具时是否自动弹出或切到浏览器分屏 |
| `orcaCliPath` | `""` | 可选覆盖 `orca` 可执行文件路径；留空自动从当前 Orca 应用发现 |

## Skills 与只读边界

- Orca manifest 的 `contributes.skills` 目前为保留字段，因此 MCP `initialize` 会指引 Agent 在运行期**只读读取**本机上游技能：
  - `~/.minedesign/marketplace/plugins/minedesign/skills/design/SKILL.md`
  - `~/.minedesign/marketplace/plugins/minedesign/skills/design-system/SKILL.md`
- **只读原则**：本插件绝不修改 `~/.minedesign` 或 Codex 配置；运行时桥发现文件仅保存在 `~/.orca/minedesign-bridge.json`（权限 `0o600`）。

许可：[MIT](LICENSE)
