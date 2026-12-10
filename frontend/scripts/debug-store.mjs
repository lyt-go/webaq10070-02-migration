#!/usr/bin/env node
/**
 * 内部排障资料库：接收端、待交付队列与故障定位。
 *
 * 设计约束（对应上线流程）：
 *  - 公开网站和内部资料分开交付。接收端不可写只影响排障资料，绝不影响网站上线。
 *  - 交付失败的排障包会整包留存在待交付队列里（不是引用构建目录），
 *    所以发布机继续打包下一个版本、甚至源码已经变化，队列里的旧包仍能原样重试。
 *  - 交付幂等且按发布版本隔离：同一版本重复交付只校验不覆盖；内容对不上就拒绝，
 *    原有资料继续可用。
 *  - 查询以报告里的“入口 + 发布版本 + 脚本位置”为准，版本资料缺失或脚本不在
 *    该版本的映射清单里，都明确返回“无法定位”。
 *
 * 目录结构（默认 <repo>/internal-debug-store）：
 *   versions/<release>/manifest.json|maps/|sources/|release.txt
 *   reports/<reportId>.json
 *
 * 用法：
 *   node scripts/debug-store.mjs deliver --package debug-packages/<id>
 *   node scripts/debug-store.mjs retry --pending debug-packages/pending
 *   node scripts/debug-store.mjs ingest --file report.json
 *   node scripts/debug-store.mjs lookup --report <reportId>
 *   node scripts/debug-store.mjs lookup --release <id> --entry /desk.html \
 *        --script /assets/desk-xxx.js --line 1 --column 120
 *   node scripts/debug-store.mjs versions
 */
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const { SourceMapConsumer } = require('source-map-js')

const FRONTEND_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

export const DEFAULT_STORE =
  process.env.DEBUG_STORE?.trim() || join(FRONTEND_ROOT, '..', 'internal-debug-store')
export const DEFAULT_PENDING =
  process.env.DEBUG_PENDING?.trim() || join(FRONTEND_ROOT, 'debug-packages', 'pending')

const UNLOCATABLE = '无法定位'

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function isWritableDir(dir) {
  try {
    mkdirSync(dir, { recursive: true })
    const probe = join(dir, `.write-probe-${process.pid}`)
    writeFileSync(probe, 'ok')
    rmSync(probe, { force: true })
    return true
  } catch {
    return false
  }
}

function listFiles(dir, base = dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) listFiles(abs, base, out)
    else if (entry.isFile()) out.push(relative(base, abs).split(sep).join('/'))
  }
  return out.sort()
}

/** 排障包自身内容（不含接收端写入的交付/入队元数据）。 */
function packageDigest(pkgDir) {
  const hash = createHash('sha256')
  for (const rel of listFiles(pkgDir)) {
    if (rel === 'delivery.json' || rel === 'pending.json') continue
    hash.update(rel)
    hash.update('\0')
    hash.update(readFileSync(join(pkgDir, rel)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

// ===== 排障包校验 =====

/**
 * 校验排障包内部自洽：清单里的每个生成文件都能找到对应 map，
 * map 的 file 与生成文件一致，快照文件确实存在。
 * @returns {{ok: true, manifest: object} | {ok: false, reason: string}}
 */
export function inspectPackage(pkgDir) {
  const manifestPath = join(pkgDir, 'manifest.json')
  if (!existsSync(manifestPath)) return { ok: false, reason: '排障包缺少 manifest.json' }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return { ok: false, reason: 'manifest.json 无法解析' }
  }
  if (!manifest?.version) return { ok: false, reason: 'manifest.json 缺少发布版本' }
  if (!manifest.generatedToSources || typeof manifest.generatedToSources !== 'object') {
    return { ok: false, reason: 'manifest.json 缺少映射索引' }
  }

  for (const [generated, entry] of Object.entries(manifest.generatedToSources)) {
    if (!entry?.map) return { ok: false, reason: `${generated} 没有登记映射文件` }
    const mapPath = join(pkgDir, 'maps', entry.map)
    if (!existsSync(mapPath)) return { ok: false, reason: `${generated} 的映射文件缺失：${entry.map}` }
    let map
    try {
      map = JSON.parse(readFileSync(mapPath, 'utf8'))
    } catch {
      return { ok: false, reason: `${generated} 的映射文件无法解析` }
    }
    if (map.file && basename(generated) !== basename(map.file)) {
      return { ok: false, reason: `${entry.map} 对应的脚本不是 ${basename(generated)}` }
    }
  }

  // 公开包里的每个 JS 都必须有映射；否则“脚本和排障资料对不上”
  for (const file of manifest.publicFiles ?? []) {
    if (!/\.(js|mjs)$/i.test(file.path)) continue
    if (!manifest.generatedToSources[file.path]) {
      return { ok: false, reason: `脚本 ${file.path} 没有对应的排障映射` }
    }
  }

  for (const source of manifest.sourceFiles ?? []) {
    if (!existsSync(join(pkgDir, 'sources', source))) {
      return { ok: false, reason: `源文件快照缺失：${source}` }
    }
  }
  return { ok: true, manifest }
}

// ===== 交付 =====

function versionDir(store, version) {
  return join(store, 'versions', version)
}

/**
 * 交付一个排障包到内部资料库。
 * 幂等：同版本同内容再次交付返回 ok；同版本不同内容拒绝，不覆盖已有资料。
 */
export function deliverPackage(pkgDir, { store = DEFAULT_STORE } = {}) {
  const inspected = inspectPackage(pkgDir)
  if (!inspected.ok) return { ok: false, version: null, reason: inspected.reason }
  const { manifest } = inspected
  const version = manifest.version

  if (!isWritableDir(store)) {
    return { ok: false, version, reason: '内部排障接收端暂时不可写' }
  }

  const versions = join(store, 'versions')
  mkdirSync(versions, { recursive: true })
  const dest = versionDir(store, version)
  const digest = packageDigest(pkgDir)

  if (existsSync(dest)) {
    const existing = packageDigest(dest)
    if (existing !== digest) {
      return {
        ok: false,
        version,
        reason: `发布版本 ${version} 已有排障资料且内容不一致，拒绝覆盖（旧资料继续可用）`,
      }
    }
    return { ok: true, version, reused: true, digest }
  }

  const tmp = join(versions, `.incoming-${version}-${process.pid}`)
  rmSync(tmp, { recursive: true, force: true })
  try {
    cpSync(pkgDir, tmp, { recursive: true })
    writeFileSync(
      join(tmp, 'delivery.json'),
      `${JSON.stringify({ version, digest, deliveredAt: new Date().toISOString() }, null, 2)}\n`,
    )
    renameSync(tmp, dest)
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true })
    return { ok: false, version, reason: `写入接收端失败：${error?.message ?? error}` }
  }
  return { ok: true, version, digest }
}

/** 接收端不可写时，把整包复制进待交付队列（不引用构建目录）。 */
export function spoolPackage(
  pkgDir,
  { pending = DEFAULT_PENDING, reason = '', store = DEFAULT_STORE } = {},
) {
  const inspected = inspectPackage(pkgDir)
  if (!inspected.ok) return { ok: false, reason: inspected.reason }
  const version = inspected.manifest.version
  const dest = join(pending, version)
  const digest = packageDigest(pkgDir)
  if (existsSync(dest)) {
    if (packageDigest(dest) === digest) return { ok: true, version, alreadyQueued: true }
    return { ok: false, version, reason: `待交付队列里已有 ${version} 且内容不同` }
  }
  mkdirSync(pending, { recursive: true })
  const tmp = join(pending, `.incoming-${version}-${process.pid}`)
  rmSync(tmp, { recursive: true, force: true })
  cpSync(pkgDir, tmp, { recursive: true })
  writeFileSync(
    join(tmp, 'pending.json'),
    `${JSON.stringify(
      { version, digest, queuedAt: new Date().toISOString(), reason, store },
      null,
      2,
    )}\n`,
  )
  renameSync(tmp, dest)
  return { ok: true, version }
}

/** 待交付条目记录的目标资料库；重试时默认回到同一个接收端。 */
function pendingTarget(pkgDir) {
  const file = join(pkgDir, 'pending.json')
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))?.store ?? null
  } catch {
    return null
  }
}

/**
 * 重试交付：逐个处理待交付队列，始终使用队列里原来的发布版本。
 * 每个条目交付到它入队时记录的目标资料库（可用 store 参数统一覆盖）。
 * 成功的条目出队；失败的保留，等待下次重试。
 */
export function retryPending({ pending = DEFAULT_PENDING, store = null } = {}) {
  const delivered = []
  const failed = []
  if (!existsSync(pending)) return { delivered, failed }
  for (const version of readdirSync(pending).sort()) {
    if (version.startsWith('.')) continue
    const pkgDir = join(pending, version)
    if (!statSync(pkgDir).isDirectory()) continue
    const targetStore = store ?? pendingTarget(pkgDir) ?? DEFAULT_STORE
    const result = deliverPackage(pkgDir, { store: targetStore })
    if (result.ok) {
      rmSync(pkgDir, { recursive: true, force: true })
      delivered.push({ version, store: targetStore, reused: Boolean(result.reused) })
    } else {
      failed.push({ version, store: targetStore, reason: result.reason })
    }
  }
  return { delivered, failed }
}

// ===== 报告 =====

const REPORT_FIELDS = ['release', 'entry', 'script', 'line', 'column', 'message', 'stack']

function canonicalReport(report) {
  const picked = {}
  for (const field of REPORT_FIELDS) {
    if (report[field] !== undefined && report[field] !== null) picked[field] = report[field]
  }
  return picked
}

/** 接入一条浏览器报告。接收端不可写时返回失败，由上报端稍后重发。 */
export function ingestReport(input, { store = DEFAULT_STORE } = {}) {
  if (!input || typeof input !== 'object') return { ok: false, reason: '报告格式异常' }
  const report = canonicalReport(input)
  if (!report.release) return { ok: false, reason: '报告缺少发布版本' }
  if (!report.script) return { ok: false, reason: '报告缺少脚本位置' }
  const id = sha256(JSON.stringify(report)).slice(0, 16)
  if (!isWritableDir(join(store, 'reports'))) {
    return { ok: false, reason: '内部报告接收端暂时不可写' }
  }
  const target = join(store, 'reports', `${id}.json`)
  if (!existsSync(target)) {
    writeFileSync(
      target,
      `${JSON.stringify({ id, receivedAt: new Date().toISOString(), ...report }, null, 2)}\n`,
    )
  }
  return { ok: true, id }
}

export function readReport(reportId, { store = DEFAULT_STORE } = {}) {
  const target = join(store, 'reports', `${reportId}.json`)
  if (!existsSync(target)) return null
  try {
    return JSON.parse(readFileSync(target, 'utf8'))
  } catch {
    return null
  }
}

// ===== 定位 =====

function normalizeScript(script) {
  let value = String(script ?? '').trim()
  if (!value) return ''
  value = value.replace(/^[a-z]+:\/\/[^/]+/i, '')
  value = value.split('?')[0].split('#')[0]
  try {
    value = decodeURIComponent(value)
  } catch {
    /* 保持原样 */
  }
  return value.replace(/^\/+/, '')
}

function findGeneratedFile(manifest, script) {
  const wanted = normalizeScript(script)
  if (!wanted) return null
  const keys = Object.keys(manifest.generatedToSources ?? {})
  const exact = keys.find(key => key === wanted)
  if (exact) return exact
  const byBase = keys.filter(key => basename(key) === basename(wanted))
  return byBase.length === 1 ? byBase[0] : null
}

/**
 * 在资料库里定位一条“发布版本 + 脚本位置”。
 * @returns {{located: boolean, reason?: string, ...}}
 */
export function resolveLocation(
  { release, entry, script, line, column, scriptHash },
  { store = DEFAULT_STORE } = {},
) {
  const version = String(release ?? '').trim()
  if (!version) return { located: false, reason: '报告缺少发布版本' }

  const dir = versionDir(store, version)
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    return { located: false, release: version, reason: `缺少发布版本 ${version} 的排障资料` }
  }

  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return { located: false, release: version, reason: `${version} 的排障资料无法解析` }
  }

  const generated = findGeneratedFile(manifest, script)
  if (!generated) {
    return {
      located: false,
      release: version,
      reason: `脚本 ${script ?? '(未提供)'} 不在发布版本 ${version} 的映射清单里，脚本与排障资料对不上`,
    }
  }

  if (scriptHash) {
    const expected = (manifest.publicFiles ?? []).find(file => file.path === generated)?.sha256
    if (!expected || expected !== String(scriptHash)) {
      return {
        located: false,
        release: version,
        generated,
        reason: `脚本 ${generated} 的摘要与发布版本 ${version} 的排障资料不一致`,
      }
    }
  }

  const entryPath = normalizeScript(entry)
  // 报告没给入口时不做入口核对，只按脚本定位
  const entryAvailable = entryPath
    ? (manifest.entries ?? []).some(item => normalizeScript(item) === entryPath)
    : undefined

  const entryInfo = manifest.generatedToSources[generated]
  const mapPath = join(dir, 'maps', entryInfo.map)
  if (!existsSync(mapPath)) {
    return { located: false, release: version, generated, reason: `映射文件缺失：${entryInfo.map}` }
  }

  const generatedLine = Number(line)
  const generatedColumn = Number(column)
  if (!Number.isFinite(generatedLine) || generatedLine < 1) {
    return { located: false, release: version, generated, reason: '报告缺少有效的行号' }
  }

  let map
  try {
    map = JSON.parse(readFileSync(mapPath, 'utf8'))
  } catch {
    return { located: false, release: version, generated, reason: `映射文件无法解析：${entryInfo.map}` }
  }

  const consumer = new SourceMapConsumer(map)
  const original = consumer.originalPositionFor({
    // 浏览器 colno 从 1 开始，source map 列从 0 开始
    line: generatedLine,
    column: Number.isFinite(generatedColumn) && generatedColumn > 0 ? generatedColumn - 1 : 0,
  })
  if (!original?.source || original.line == null) {
    return {
      located: false,
      release: version,
      generated,
      reason: `${generated}:${generatedLine}:${generatedColumn || 0} 没有对应的源文件行号`,
    }
  }

  // map 里的 source 是构建时的相对路径；用清单里的 sourceMap 换成发布时记录的路径。
  // 兼容旧清单（没有 sourceMap 字段）时原样返回 source。
  const mapped = entryInfo.sourceMap ? entryInfo.sourceMap[original.source] : original.source
  const sourceFile = mapped === undefined ? original.source : mapped
  if (sourceFile == null) {
    return {
      located: false,
      release: version,
      generated,
      reason: `${generated}:${generatedLine}:${generatedColumn || 0} 指向依赖文件，不属于本次发布源码`,
    }
  }

  return {
    located: true,
    release: version,
    entry: entry ?? null,
    entryAvailable,
    script: generated,
    generatedLine,
    generatedColumn: Number.isFinite(generatedColumn) && generatedColumn > 0 ? generatedColumn : 1,
    sourceFile,
    sourceLine: original.line,
    sourceColumn: original.column + 1,
    sourceName: original.name ?? null,
    sourceSnapshot: (manifest.sourceFiles ?? []).includes(sourceFile),
    location: `${sourceFile}:${original.line}:${original.column + 1}`,
  }
}

/** 先按报告 ID 找到原始报告，再定位。 */
export function lookupReport(reportId, { store = DEFAULT_STORE } = {}) {
  const report = readReport(reportId, { store })
  if (!report) return { located: false, reason: `没有找到报告 ${reportId}` }
  const result = resolveLocation(report, { store })
  return { ...result, reportId, report }
}

/**
 * 入口不在该版本的映射清单里时，明确提示“入口对不上”，
 * 但仍可依据脚本位置给出源文件行号（脚本是更精确的定位依据）。
 */
function withEntryWarning(result, entry) {
  if (!result?.located || result.entryAvailable !== false) return result
  return {
    ...result,
    reason: `入口 ${entry ?? result.entry ?? '(未提供)'} 不在发布版本 ${result.release} 的入口清单里，请核对报告`,
  }
}

// ===== CLI =====

function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = {}
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const next = rest[i + 1]
    if (next === undefined || next.startsWith('--')) {
      options[key] = true
      continue
    }
    options[key] = next
    i++
  }
  return { command, options }
}

function printResult(result, asJson) {
  if (asJson) {
    console.log(JSON.stringify(result, null, 2))
    return
  }
  if (result.located) {
    console.log(`发布版本: ${result.release}`)
    console.log(`入口: ${result.entry ?? '(未提供)'}${result.entryAvailable === false ? '（不在该版本入口清单）' : ''}`)
    console.log(`脚本: /${result.script} @ ${result.generatedLine}:${result.generatedColumn}`)
    console.log(`定位结果: ${result.location}`)
    if (result.reason) console.log(`注意: ${result.reason}`)
    if (!result.sourceSnapshot) console.log('注意: 该源文件没有随包快照，只能定位到路径和行号')
    return
  }
  console.log(`发布版本: ${result.release ?? '(未知)'}`)
  console.log(`定位结果: ${UNLOCATABLE}（${result.reason ?? '资料不足'}）`)
}

async function main() {
  const [, , ...argv] = process.argv
  const { command, options } = parseArgs(argv)
  const store = options.store ? resolve(String(options.store)) : DEFAULT_STORE
  const pending = options.pending ? resolve(String(options.pending)) : DEFAULT_PENDING
  const asJson = Boolean(options.json)

  if (!command || command === 'help' || options.help) {
    console.log('用法: debug-store.mjs <deliver|retry|ingest|lookup|versions> [选项]')
    process.exit(command ? 0 : 1)
  }

  if (command === 'deliver') {
    if (!options.package) throw new Error('缺少 --package')
    const result = deliverPackage(resolve(String(options.package)), { store })
    if (asJson) console.log(JSON.stringify(result, null, 2))
    else if (result.ok) console.log(`已交付发布版本 ${result.version}${result.reused ? '（已存在，校验一致）' : ''}`)
    else console.error(`交付失败: ${result.reason}`)
    process.exit(result.ok ? 0 : 1)
  }

  if (command === 'retry') {
    const result = retryPending({ pending, store: options.store ? store : null })
    if (asJson) console.log(JSON.stringify(result, null, 2))
    else {
      for (const item of result.delivered) console.log(`已交付 ${item.version}`)
      for (const item of result.failed) console.error(`仍未交付 ${item.version}: ${item.reason}`)
      if (!result.delivered.length && !result.failed.length) console.log('待交付队列为空')
    }
    process.exit(result.failed.length ? 2 : 0)
  }

  if (command === 'ingest') {
    let raw = options.json
    if (options.file) raw = readFileSync(resolve(String(options.file)), 'utf8')
    if (raw === undefined) raw = readFileSync(0, 'utf8')
    let report
    try {
      report = JSON.parse(String(raw))
    } catch {
      console.error('报告 JSON 无法解析')
      process.exit(1)
    }
    const result = ingestReport(report, { store })
    if (asJson) console.log(JSON.stringify(result, null, 2))
    else if (result.ok) console.log(`已接收报告 ${result.id}`)
    else console.error(`接收失败: ${result.reason}`)
    process.exit(result.ok ? 0 : 1)
  }

  if (command === 'lookup') {
    let result
    if (options.report) result = withEntryWarning(lookupReport(String(options.report), { store }), undefined)
    else {
      result = resolveLocation(
        {
          release: options.release,
          entry: options.entry,
          script: options.script,
          line: options.line,
          column: options.column,
          scriptHash: options['script-hash'],
        },
        { store },
      )
      result.release = result.release ?? options.release
      result = withEntryWarning(result, options.entry)
    }
    printResult(result, asJson)
    process.exit(result.located ? 0 : 3)
  }

  if (command === 'versions') {
    const dir = join(store, 'versions')
    const versions = existsSync(dir)
      ? readdirSync(dir).filter(name => !name.startsWith('.') && statSync(join(dir, name)).isDirectory()).sort()
      : []
    if (asJson) console.log(JSON.stringify({ store, versions }, null, 2))
    else if (!versions.length) console.log(`资料库为空：${store}`)
    else for (const version of versions) console.log(version)
    process.exit(0)
  }

  console.error(`未知命令: ${command}`)
  process.exit(1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error?.stack || String(error))
    process.exit(1)
  })
}
