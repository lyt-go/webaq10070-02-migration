#!/usr/bin/env node
/**
 * 生产发布打包：公开包（public）与内部排障包（internal）分开交付。
 *
 * 产物：
 *   dist/                  只含网站运行所需资源，任何映射文件都不在这里。
 *                          JS 里不会残留 sourceMappingURL，访客请求 *.map 只能拿到 404。
 *   debug-packages/<id>/   内部排障包：
 *       manifest.json      发布版本、文件清单、入口、生成文件 -> 源文件索引
 *       sources/           参与构建的源文件快照（来自本期 map 的 sourcesContent）
 *       maps/              source map，供排障工具还原发布版本的行号
 *       release.txt        发布报告（入口 / 版本 / 脚本位置）
 *
 * 内部包不是在公开包上“补一份 map”：公开包与内部包分别构建，
 * 但内部构建用 write:false 只取 map，并校验生成的 JS 与公开包逐字节一致，
 * 保证 map 里的行号就是本次实际发布文件的行号。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { FRONTEND_ROOT, resolveReleaseId } from './release-id.mjs'

const PUBLIC_OUT = process.env.PUBLIC_OUT?.trim() || 'dist'
const DEBUG_ROOT = process.env.DEBUG_OUT?.trim() || 'debug-packages'

function fail(message) {
  console.error(`\n[release] 失败：${message}\n`)
  process.exit(1)
}

function listFiles(dir, base = dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) {
      listFiles(abs, base, out)
    } else if (entry.isFile()) {
      out.push(relative(base, abs).split(sep).join('/'))
    }
  }
  return out.sort()
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function runViteBuild(outDir, extraEnv, define = {}) {
  const viteBin = join(FRONTEND_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
  if (!existsSync(viteBin)) fail(`找不到 vite：${viteBin}，请先执行 npm ci`)
  const result = spawnSync(
    process.execPath,
    [viteBin, 'build', '--outDir', outDir, '--emptyOutDir'],
    {
      cwd: FRONTEND_ROOT,
      env: {
        ...process.env,
        INTERNAL_DEBUG: '',
        __BT_DEFINE__: JSON.stringify(define),
        ...extraEnv,
      },
      stdio: 'inherit',
    },
  )
  if (result.status !== 0) fail(`vite build 失败（${outDir}），退出码 ${result.status}`)
}

// ===== 公开包 =====

/** 从公开包中抹掉一切 sourcemap 痕迹（防御性处理：即使配置被改也不会泄露）。 */
function stripSourcemapReferences(outDir) {
  const removed = []
  for (const rel of listFiles(outDir)) {
    const abs = join(outDir, rel)
    if (rel.endsWith('.map')) {
      rmSync(abs)
      removed.push(rel)
      continue
    }
    if (!/\.(js|mjs|cjs|css|html)$/i.test(rel)) continue
    const source = readFileSync(abs, 'utf8')
    const stripped = source
      .replace(/\/\/[#@]\s*sourceMappingURL=[^\s'"]+\s*$/gm, '')
      .replace(/\/\*[#@]\s*sourceMappingURL=[^*]+\*\//g, '')
      .replace(/[#@]\s*sourceMappingURL=[^\s'"]+/g, '')
    if (stripped !== source) {
      writeFileSync(abs, stripped)
      removed.push(`${rel} (sourceMappingURL)`)
    }
  }
  return removed
}

function buildPublicBundle(outDir, define) {
  rmSync(outDir, { recursive: true, force: true })
  // 公开包不允许生成 sourcemap：既不下发，也不留在产物里。
  runViteBuild(outDir, {}, define)
  const strayMaps = listFiles(outDir).filter(rel => rel.endsWith('.map'))
  if (strayMaps.length) fail(`公开包中出现了映射文件：${strayMaps.join(', ')}`)
  return stripSourcemapReferences(outDir)
}

// ===== 内部排障包 =====

function writeBundleOutputs(outputs, outDir) {
  for (const chunk of outputs) {
    const target = join(outDir, chunk.fileName)
    mkdirSync(dirname(target), { recursive: true })
    if (chunk.type === 'asset') {
      writeFileSync(target, chunk.source)
      continue
    }
    writeFileSync(target, chunk.code)
    if (chunk.map) writeFileSync(`${target}.map`, JSON.stringify(chunk.map))
  }
}

/** 与公开包同源、同配置地重建一次，只取 source map。 */
async function buildInternalBundle(stagingDir, define) {
  rmSync(stagingDir, { recursive: true, force: true })
  mkdirSync(stagingDir, { recursive: true })
  const { build } = await import('vite')
  // 同一次进程内的构建也要拿到与公开包相同的版本号常量。
  const previous = process.env.__BT_DEFINE__
  process.env.__BT_DEFINE__ = JSON.stringify(define)
  try {
    const bundle = await build({
      root: FRONTEND_ROOT,
      configFile: join(FRONTEND_ROOT, 'vite.config.ts'),
      logLevel: 'warn',
      build: {
        outDir: stagingDir,
        emptyOutDir: true,
        sourcemap: 'hidden',
        write: false,
      },
    })
    const outputs = Array.isArray(bundle)
      ? bundle.flatMap(item => item.output ?? [])
      : bundle.output ?? []
    writeBundleOutputs(outputs, stagingDir)
  } finally {
    if (previous === undefined) delete process.env.__BT_DEFINE__
    else process.env.__BT_DEFINE__ = previous
  }
  return stagingDir
}

/** 把 map 里的 source 字段还原成工作区里的真实文件。 */
function resolveSourceFile(source, mapDir) {
  const candidates = [resolve(mapDir, source), resolve(FRONTEND_ROOT, source)]
  const normalized = source.split(sep).join('/')
  const markerIndex = normalized.lastIndexOf('/frontend/')
  if (markerIndex >= 0) {
    candidates.push(join(FRONTEND_ROOT, normalized.slice(markerIndex + '/frontend/'.length)))
  }
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

/** 读取内部构建的每份 map，产出“生成文件 -> 源文件”的索引与源文件快照。 */
function collectSources(internalDir) {
  const generatedToSources = {}
  const sourceFiles = new Map()

  for (const rel of listFiles(internalDir)) {
    if (!rel.endsWith('.map')) continue
    const mapPath = join(internalDir, rel)
    const mapDir = dirname(mapPath)
    const map = JSON.parse(readFileSync(mapPath, 'utf8'))
    const sources = []
    // map 里的 source 是相对构建暂存目录的路径，换位置后就失效；
    // 这里登记成“map 原始 source -> 工作区相对路径”，定位时按图索骥。
    const sourceMap = {}
    for (let i = 0; i < (map.sources ?? []).length; i++) {
      const raw = map.sources[i]
      if (raw.includes('node_modules/') || raw.includes('virtual:') || raw.startsWith('\0')) {
        sourceMap[raw] = null
        continue
      }
      if (raw.includes('?vue&type=')) {
        sourceMap[raw] = null
        continue
      }
      const abs = resolveSourceFile(raw, mapDir)
      if (!abs) {
        sourceMap[raw] = null
        continue
      }
      const path = relative(FRONTEND_ROOT, abs).split(sep).join('/')
      sourceMap[raw] = path
      if (!sources.some(item => item.path === path)) sources.push({ path })
      if (!sourceFiles.has(path) && map.sourcesContent?.[i] != null) {
        sourceFiles.set(path, map.sourcesContent[i])
      }
    }
    generatedToSources[rel.replace(/\.map$/, '')] = { map: rel, sources, sourceMap }
  }
  return { generatedToSources, sourceFiles }
}

function writeDebugPackage({ internalDir, publicDir, rootDir, version, publicStripped }) {
  const pkgDir = join(rootDir, version)
  rmSync(pkgDir, { recursive: true, force: true })
  const mapsDir = join(pkgDir, 'maps')
  const sourcesDir = join(pkgDir, 'sources')
  mkdirSync(mapsDir, { recursive: true })
  mkdirSync(sourcesDir, { recursive: true })

  const { generatedToSources, sourceFiles } = collectSources(internalDir)

  for (const rel of listFiles(internalDir)) {
    if (!rel.endsWith('.map')) continue
    const target = join(mapsDir, rel)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(internalDir, rel), target)
  }

  for (const [path, content] of sourceFiles) {
    const target = join(sourcesDir, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }

  const publicFiles = listFiles(publicDir).map(path => ({
    path,
    size: statSync(join(publicDir, path)).size,
    sha256: sha256(join(publicDir, path)),
  }))

  const manifest = {
    version,
    builtAt: new Date().toISOString(),
    publicRoot: basename(publicDir),
    entries: publicFiles.filter(file => file.path.endsWith('.html')).map(file => `/${file.path}`),
    publicFiles,
    // 生成文件 -> 源文件：值班工具据此把堆栈行号还原到发布版本
    generatedToSources,
    sourceFiles: [...sourceFiles.keys()].sort(),
    // 明确记录公开包已经清理过映射引用
    publicBundle: {
      sourcemapReferences: false,
      stripped: publicStripped,
    },
  }
  writeFileSync(join(pkgDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

  writeFileSync(
    join(pkgDir, 'release.txt'),
    [
      `发布版本: ${version}`,
      `入口: ${manifest.entries.join(', ')}`,
      `发布包: ${PUBLIC_OUT}/ (${publicFiles.length} 个文件)`,
      `排障包: ${relative(process.cwd(), pkgDir) || '.'}/`,
      `映射目录: ${relative(process.cwd(), mapsDir)}/`,
      `源文件快照: ${relative(process.cwd(), sourcesDir)}/`,
      `来源索引: ${relative(process.cwd(), join(pkgDir, 'manifest.json'))} (generatedToSources)`,
      '',
    ].join('\n'),
  )

  return { pkgDir, manifest }
}

// ===== 入口 =====

async function main() {
  const version = resolveReleaseId()
  const publicDir = resolve(FRONTEND_ROOT, PUBLIC_OUT)
  const debugRoot = resolve(FRONTEND_ROOT, DEBUG_ROOT)
  const staging = join(FRONTEND_ROOT, 'node_modules', '.cache', 'build-trace-internal', version)

  console.log(`\n[release] 发布版本 ${version}`)
  console.log(`[release] 公开包 -> ${publicDir}`)
  console.log(`[release] 排障包 -> ${join(debugRoot, version)}`)

  const stripped = buildPublicBundle(publicDir, { __APP_RELEASE__: version })
  const internalDir = await buildInternalBundle(staging, { __APP_RELEASE__: version })

  // 校验：内部构建生成的运行资源必须和公开包逐字节一致（否则行号对不上）
  for (const rel of listFiles(internalDir)) {
    if (!/\.(js|mjs|css|html)$/i.test(rel)) continue
    const published = join(publicDir, rel)
    if (!existsSync(published)) fail(`公开包缺少 ${rel}，两次构建结果不一致`)
    if (!readFileSync(published).equals(readFileSync(join(internalDir, rel)))) {
      fail(`${rel} 在公开包与内部构建中不一致，无法保证行号对应`)
    }
  }

  mkdirSync(debugRoot, { recursive: true })
  const { manifest } = writeDebugPackage({
    internalDir,
    publicDir,
    rootDir: debugRoot,
    version,
    publicStripped: stripped,
  })

  rmSync(staging, { recursive: true, force: true })

  console.log(`[release] 完成：${manifest.entries.join(', ')}`)
  console.log(
    `[release] 排障包 ${manifest.sourceFiles.length} 个源文件，${Object.keys(manifest.generatedToSources).length} 份映射`,
  )
}

main().catch(error => fail(error?.stack || String(error)))
