#!/usr/bin/env node
/**
 * 回滚到之前的发布版本：只切换线上静态资源。
 *
 * 内部排障资料按版本保存，回滚不会删除任何版本的资料：
 * 旧版本的报告继续可查；新版本的报告取决于它的排障包是否成功交付，
 * 没交付的保持“无法定位”，等接收端恢复后重试即可。
 *
 * 用法：
 *   node scripts/rollback.mjs [--to <version>] [--web-root ../web-root]
 *   不带 --to 时回滚到当前版本的前一个发布版本。
 */
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { activate, readState } from './publish.mjs'

const FRONTEND_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

function parseArgs(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) options[key] = true
    else {
      options[key] = next
      i++
    }
  }
  return options
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const webRoot = resolve(
    FRONTEND_ROOT,
    options['web-root'] ? String(options['web-root']) : join('..', 'web-root'),
  )
  const state = readState(webRoot)
  if (!state.current) throw new Error(`线上还没有发布记录：${webRoot}`)

  let target = options.to ? String(options.to) : null
  if (!target) {
    const history = [...state.history]
    const index = history.lastIndexOf(state.current)
    target = index > 0 ? history[index - 1] : null
    if (!target) throw new Error(`没有可回滚的上一个版本（当前 ${state.current}）`)
  }

  if (target === state.current) {
    console.log(`[rollback] 当前已经是 ${target}`)
    return
  }

  const next = activate(webRoot, target)
  console.log(`[rollback] 已从 ${state.current} 切回 ${target}`)
  console.log('[rollback] 各版本排障资料保持独立，旧报告仍按原发布版本查询')
  void next
}

try {
  main()
} catch (error) {
  console.error(`[rollback] 失败：${error?.message ?? error}`)
  process.exit(1)
}
