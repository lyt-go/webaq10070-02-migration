#!/usr/bin/env node
/**
 * 上线 / 回滚入口。
 *
 * 上线只做两件事，且顺序固定：
 *   1. 把公开包原子切换到线上目录（网站先上线）；
 *   2. 尝试把内部排障包交付到内部资料库。
 *
 * 第 2 步失败不会影响第 1 步：排障包会被完整复制进待交付队列，
 * 值班人员可用 `scripts/debug-store.mjs retry` 在网络/接收端恢复后重试，
 * 重试始终使用排障包自带的发布版本，不需要重新构建本次版本。
 *
 * 目录结构（WEB_ROOT，默认 ../web-root）：
 *   releases/<version>/         每个发布版本的静态资源（回滚目标）
 *   current -> releases/<ver>   线上正在服务的版本
 *   state.json                  当前版本与发布历史
 *
 * 用法：
 *   node scripts/publish.mjs [--web-root ../web-root] [--store ../internal-debug-store]
 *   node scripts/rollback.mjs --to <version>
 */
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FRONTEND_ROOT } from './release-id.mjs'
import { deliverPackage, spoolPackage, DEFAULT_STORE, DEFAULT_PENDING } from './debug-store.mjs'

function parseArgs(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) {
      options[key] = true
    } else {
      options[key] = next
      i++
    }
  }
  return options
}

export function readState(webRoot) {
  const file = join(webRoot, 'state.json')
  if (!existsSync(file)) return { current: null, history: [] }
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { current: null, history: [] }
  }
}

function writeState(webRoot, state) {
  const file = join(webRoot, 'state.json')
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`)
}

/** 原子切换线上版本：先建临时软链，再 rename 覆盖 current。 */
export function activate(webRoot, version) {
  const target = join(webRoot, 'releases', version)
  if (!existsSync(target)) throw new Error(`没有找到发布版本 ${version} 的静态资源：${target}`)
  const link = join(webRoot, 'current')
  const tmp = join(webRoot, `.current-${process.pid}`)
  rmSync(tmp, { force: true })
  symlinkSync(relative(webRoot, target), tmp, 'dir')
  renameSync(tmp, link)
  const state = readState(webRoot)
  if (!state.history.includes(version)) state.history.push(version)
  state.current = version
  state.updatedAt = new Date().toISOString()
  writeState(webRoot, state)
  return state
}

/** 从公开包的 index.html 读取注入的发布版本，防止目录名与页面内版本不一致。 */
function readBundleVersion(publicDir) {
  const html = readFileSync(join(publicDir, 'index.html'), 'utf8')
  const match = html.match(/<meta\s+name="app-release"\s+content="([^"]+)"/i)
  return match ? match[1] : null
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const publicDir = resolve(FRONTEND_ROOT, options.public ? String(options.public) : 'dist')
  const webRoot = resolve(FRONTEND_ROOT, options['web-root'] ? String(options['web-root']) : join('..', 'web-root'))
  const store = options.store ? resolve(String(options.store)) : DEFAULT_STORE
  const pending = options.pending ? resolve(String(options.pending)) : DEFAULT_PENDING

  if (!existsSync(join(publicDir, 'index.html'))) {
    throw new Error(`公开包不完整：${publicDir}/index.html 不存在，请先运行 build-release.mjs`)
  }

  const version = readBundleVersion(publicDir)
  if (!version) {
    throw new Error('公开包页面缺少 app-release 标记，请用 scripts/build-release.mjs 构建')
  }

  // 1) 网站上线：无论内部资料如何，这一步都必须完成
  mkdirSync(join(webRoot, 'releases'), { recursive: true })
  const releaseDir = join(webRoot, 'releases', version)
  rmSync(releaseDir, { recursive: true, force: true })
  cpSync(publicDir, releaseDir, { recursive: true })
  activate(webRoot, version)
  console.log(`[publish] 网站已上线：${version}（入口 / 与 /desk.html）`)

  // 2) 内部排障资料交付：失败只入队，不影响上线
  const pkgDir = options.debug
    ? resolve(String(options.debug))
    : join(FRONTEND_ROOT, 'debug-packages', version)
  if (!existsSync(pkgDir)) {
    console.error(`[publish] 警告：没有找到排障包 ${pkgDir}，本次发布没有内部资料`)
    process.exitCode = 0
    return
  }

  const result = deliverPackage(pkgDir, { store })
  if (result.ok) {
    console.log(`[publish] 排障资料已交付：${version}${result.reused ? '（已存在，校验一致）' : ''}`)
    return
  }

  const spooled = spoolPackage(pkgDir, { pending, reason: result.reason, store })
  if (!spooled.ok) {
    console.error(`[publish] 排障资料交付失败且无法入队：${spooled.reason}`)
    // 网站已经上线，不把发布判为失败
    process.exitCode = 0
    return
  }
  console.error(`[publish] 内部排障接收端不可用（${result.reason}），网站已上线。`)
  console.error(`[publish] 排障包已进入待交付队列：${join(pending, version)}`)
  console.error('[publish] 接收端恢复后执行：node scripts/debug-store.mjs retry')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(`[publish] 失败：${error?.message ?? error}`)
    process.exit(1)
  })
}
