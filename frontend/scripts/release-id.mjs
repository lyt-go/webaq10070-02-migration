/**
 * 发布版本号（release id）
 *
 * 版本号由参与构建的源文件内容决定：
 *  - 同一份源码、同一份依赖锁文件，重复构建得到同一个版本号；
 *  - 源码或依赖有任何变化，版本号就会变化。
 *
 * 这样发布机重新打包下一个版本时，上一个版本的版本号不会被复用；
 * 值班报告里的版本号也能固定对应到当时的产物。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const FRONTEND_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/** 参与版本号计算的扩展名。 */
const INCLUDED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.vue',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.css',
  '.html',
  '.json',
])

/** 不参与版本号计算的目录（构建结果、依赖、缓存、发布/排障工具、发布暂存）。 */
const EXCLUDED_DIRS = new Set([
  'node_modules',
  'dist',
  'dist-internal',
  'debug-packages',
  'web-root',
  'internal-debug-store',
  'scripts',
  'coverage',
  '.vite',
  '.turbo',
])

function walk(dir, base, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
      walk(join(dir, entry.name), base, out)
      continue
    }
    if (!entry.isFile()) continue
    if (entry.name.startsWith('.')) continue
    if (entry.name.endsWith('.local')) continue
    if (!INCLUDED_EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf('.')))) continue
    out.push(relative(base, join(dir, entry.name)).split(sep).join('/'))
  }
  return out
}

/** 列出决定发布版本号的输入文件（相对 frontend 根目录，已排序）。 */
export function listReleaseInputs(root = FRONTEND_ROOT) {
  return walk(root, root, []).sort()
}

/**
 * 计算发布版本号。
 * @param {string} [root] frontend 根目录
 * @returns {string} 12 位十六进制版本号
 */
export function computeReleaseId(root = FRONTEND_ROOT) {
  const hash = createHash('sha256')
  for (const rel of listReleaseInputs(root)) {
    const abs = join(root, rel)
    if (!existsSync(abs)) continue
    hash.update(rel)
    hash.update('\0')
    hash.update(readFileSync(abs))
    hash.update('\0')
  }
  return hash.digest('hex').slice(0, 12)
}

/** 当前生效的发布版本号：允许 CI 通过 APP_RELEASE 显式指定。 */
export function resolveReleaseId(root = FRONTEND_ROOT) {
  const override = process.env.APP_RELEASE?.trim()
  if (override) return override
  return computeReleaseId(root)
}
