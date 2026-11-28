/**
 * 只读解析本机已安装的 MineDesign（绝不修改 `~/.minedesign` 或其他外部配置）。
 *
 * 解析优先级：
 *   1. 显式 `config.launch`
 *   2. 环境变量 `MINEDESIGN_CLI`
 *   3. `<dataDir>/marketplace/plugins/minedesign/.mcp.json`
 *   4. `PATH` 上的 `mdn`
 *
 * @module orca-minedesign/src/install
 */

import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, delimiter, join, resolve } from 'node:path'

const PACKAGE_NAME = '@vontean/minedesign'
const PLUGIN_DIR = join('marketplace', 'plugins', 'minedesign')
const DATA_DIR_NAME = '.minedesign'
const WORKSPACE_NAME = 'MineDesign'
const CLI_NAME = 'mdn'
const ROOT_SEARCH_DEPTH = 4

/**
 * 展开以 `~` 开头的路径。
 * @param {string} value
 * @returns {string}
 */
export function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return join(homedir(), value.slice(2))
  }
  return value
}

/** @param {string} file */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** @param {string} file */
function isFile(file) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

/** @param {string} file */
function isDirectory(file) {
  try {
    return statSync(file).isDirectory()
  } catch {
    return false
  }
}

/** @param {string} file */
function real(file) {
  try {
    return realpathSync(file)
  } catch {
    return file
  }
}

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** @param {unknown[]} args */
function cliFromArgs(args) {
  for (const arg of args) {
    if (typeof arg !== 'string') continue
    if (!/\.(?:mjs|cjs|js)$/u.test(arg)) continue
    return arg
  }
  return null
}

/**
 * @param {string[]} args
 * @param {string | null} cli
 */
function tailFromArgs(args, cli) {
  if (cli === null) return args
  const index = args.indexOf(cli)
  return index < 0 ? args : args.slice(index + 1)
}

/** @param {string} cli */
function rootFromCli(cli) {
  let directory = dirname(real(cli))
  for (let depth = 0; depth < ROOT_SEARCH_DEPTH; depth += 1) {
    const manifest = readJson(join(directory, 'package.json'))
    if (manifest !== null && manifest.name === PACKAGE_NAME) return directory
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return dirname(dirname(real(cli)))
}

/**
 * @param {string} name
 * @param {string | undefined} pathValue
 */
function findOnPath(name, pathValue) {
  for (const entry of String(pathValue ?? '').split(delimiter)) {
    if (entry === '') continue
    const candidate = join(entry, name)
    if (isFile(candidate)) return real(candidate)
  }
  return null
}

/** @param {string[]} tail */
function extraFlags(tail) {
  /** @type {string[]} */
  const extras = []
  for (let index = 0; index < tail.length; index += 1) {
    const token = tail[index]
    if (token === 'mcp') continue
    if (token === '--workspace') {
      index += 1
      continue
    }
    if (token.startsWith('--workspace=')) continue
    extras.push(token)
  }
  return extras
}

/** @param {Record<string, unknown>} config */
function dataDirOf(config) {
  const chosen = text(config.dataDir) ?? text(process.env.MINEDESIGN_HOME)
  return resolve(chosen ? expandHome(chosen) : join(homedir(), DATA_DIR_NAME))
}

/** @param {string} dataDir */
function recordedLaunch(dataDir) {
  const file = join(dataDir, PLUGIN_DIR, '.mcp.json')
  const manifest = readJson(file)
  const servers = manifest !== null && typeof manifest === 'object' ? manifest.mcpServers : null
  if (servers === null || typeof servers !== 'object') return null

  const raw = servers.minedesign ?? servers[Object.keys(servers)[0]]
  if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.args)) return null

  const cli = cliFromArgs(raw.args)
  if (cli === null) return null

  /** @type {Record<string, string>} */
  const env = {}
  if (raw.env !== null && typeof raw.env === 'object') {
    for (const [key, value] of Object.entries(raw.env)) {
      if (typeof value === 'string') env[key] = value
    }
  }
  return { command: text(raw.command) ?? process.execPath, args: raw.args.filter((arg) => typeof arg === 'string'), env }
}

/**
 * @param {Record<string, unknown>} config
 * @param {string} dataDir
 */
function workspaceOf(config, dataDir) {
  const explicit = text(config.workspace) ?? text(process.env.MINEDESIGN_WORKSPACE)
  if (explicit !== null) return resolve(expandHome(explicit))

  const recorded = text(readJson(join(dataDir, 'install.json'))?.workspace)
  if (recorded !== null && isDirectory(resolve(expandHome(recorded)))) {
    return resolve(expandHome(recorded))
  }

  return resolve(join(homedir(), WORKSPACE_NAME))
}

/**
 * @param {Record<string, unknown>} config
 * @param {string} dataDir
 * @param {string} root
 */
function skillsDirOf(config, dataDir, root) {
  /** @type {string[]} */
  const candidates = []
  const explicit = text(config.skillsDir)
  if (explicit !== null) candidates.push(resolve(expandHome(explicit)))
  candidates.push(join(dataDir, PLUGIN_DIR, 'skills'))
  candidates.push(join(root, 'skills'))
  for (const candidate of candidates) {
    if (isDirectory(candidate)) return candidate
  }
  return null
}

function assemble(parts, config, dataDir) {
  const cli = resolve(real(expandHome(parts.cli)))
  if (!isFile(cli)) {
    return { ok: false, reason: `the resolved MineDesign CLI ${cli} does not exist` }
  }

  const root = rootFromCli(cli)
  const workspace = workspaceOf(config, dataDir)
  const manifest = readJson(join(root, 'package.json'))
  const version = text(manifest?.version)

  return {
    ok: true,
    install: {
      root,
      version,
      dataDir,
      workspace,
      skillsDir: skillsDirOf(config, dataDir, root),
      cli,
      launch: {
        command: parts.command,
        args: [cli, 'mcp', ...extraFlags(parts.tail), '--workspace', workspace],
        ...parts.env !== undefined && Object.keys(parts.env).length > 0 ? { env: parts.env } : {},
      },
      origin: parts.origin,
    },
  }
}

/**
 * 解析本机 MineDesign 安装信息（只读，不抛出异常）。
 * @param {{ workspace?: unknown, skillsDir?: unknown, dataDir?: unknown, launch?: { command?: unknown, args?: unknown } }} [config]
 */
export function resolveInstall(config = {}) {
  const settings = config !== null && typeof config === 'object' ? config : {}
  const dataDir = dataDirOf(settings)

  const explicit = settings.launch
  if (explicit !== null && typeof explicit === 'object') {
    const command = text(explicit.command)
    const args = Array.isArray(explicit.args) ? explicit.args : []
    const cli = cliFromArgs(args)
    if (cli !== null && (command === null || isFile(command))) {
      return assemble(
        {
          cli,
          tail: tailFromArgs(args, cli),
          command: command ?? process.execPath,
          origin: 'config',
        },
        settings,
        dataDir,
      )
    }
  }

  const envCli = text(process.env.MINEDESIGN_CLI)
  if (envCli !== null) {
    return assemble({ cli: envCli, tail: [], command: process.execPath, origin: 'config' }, settings, dataDir)
  }

  const recorded = recordedLaunch(dataDir)
  if (recorded !== null) {
    const cli = cliFromArgs(recorded.args)
    return assemble(
      {
        cli: cli ?? recorded.command,
        tail: tailFromArgs(recorded.args, cli),
        command: process.execPath,
        env: recorded.env ?? {},
        origin: 'mcp-json',
      },
      settings,
      dataDir,
    )
  }

  const onPath = findOnPath(CLI_NAME, process.env.PATH)
  if (onPath !== null) {
    return assemble({ cli: onPath, tail: [], command: process.execPath, origin: 'path' }, settings, dataDir)
  }

  return {
    ok: false,
    reason:
      `MineDesign not found: no ${join(dataDir, PLUGIN_DIR, '.mcp.json')}, no ${CLI_NAME} on PATH. `
      + 'Install it with `npx @vontean/minedesign plugin install`, or point MINEDESIGN_CLI at dist/cli.mjs.',
  }
}
