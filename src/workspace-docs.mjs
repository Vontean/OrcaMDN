/**
 * 只读扫描 MineDesign 工作区下的设计稿（canvas.json）与设计系统（design-system.json）。
 *
 * @module orca-minedesign/src/workspace-docs
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { expandHome } from './install.mjs'

const MAX_SCAN_DEPTH = 2

/**
 * 从作品描述文件读取标题，读取失败时回退目录名。
 * @param {string} filePath
 * @param {string} fallback
 * @param {string[]} keys
 * @returns {string}
 */
function readTitle(filePath, fallback, keys) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (parsed && typeof parsed === 'object') {
      for (const key of keys) {
        const val = parsed[key]
        if (typeof val === 'string' && val.trim() !== '') return val.trim()
      }
    }
  } catch {
    /* 忽略异常 JSON */
  }
  return fallback
}

/** @param {string} filePath */
function fileMtime(filePath) {
  try {
    const st = statSync(filePath)
    return st.isFile() ? Math.round(st.mtimeMs) : null
  } catch {
    return null
  }
}

/**
 * 扫描工作目录内的 MineDesign 作品（只读、不抛出）。
 * @param {string} workspaceDir
 * @returns {{ path: string, kind: 'design' | 'design-system', title: string, updatedAt: number }[]}
 */
export function scanWorkspaceDocs(workspaceDir) {
  if (typeof workspaceDir !== 'string' || workspaceDir.trim() === '') return []
  const root = resolve(expandHome(workspaceDir.trim()))

  /** @type {{ path: string, kind: 'design' | 'design-system', title: string, updatedAt: number }[]} */
  const docs = []
  const seen = new Set()

  /**
   * @param {string} dir
   * @param {number} depth
   */
  const walk = (dir, depth) => {
    const canvasFile = join(dir, 'canvas.json')
    const canvasTime = fileMtime(canvasFile)
    if (canvasTime !== null) {
      const key = `design:${dir}`
      if (!seen.has(key)) {
        seen.add(key)
        docs.push({
          path: dir,
          kind: 'design',
          title: readTitle(canvasFile, basename(dir), ['title', 'name']),
          updatedAt: canvasTime,
        })
      }
    }

    const dsFile = join(dir, 'design-system.json')
    const dsTime = fileMtime(dsFile)
    if (dsTime !== null) {
      const key = `design-system:${dir}`
      if (!seen.has(key)) {
        seen.add(key)
        docs.push({
          path: dir,
          kind: 'design-system',
          title: readTitle(dsFile, basename(dir), ['name', 'title']),
          updatedAt: dsTime,
        })
      }
    }

    if (depth >= MAX_SCAN_DEPTH) return

    /** @type {import('node:fs').Dirent[]} */
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      walk(join(dir, entry.name), depth + 1)
    }
  }

  walk(root, 0)
  docs.sort((a, b) => (b.updatedAt - a.updatedAt) || a.title.localeCompare(b.title))
  return docs
}
