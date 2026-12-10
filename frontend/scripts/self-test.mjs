#!/usr/bin/env node
/**
 * 发布流程自检：把“上线 / 接收端不可写 / 回滚 / 打包下一版 / 重试”整条链跑一遍。
 *
 * 用法（在 frontend 下）：
 *   node scripts/self-test.mjs
 *
 * 会使用临时目录，不会触碰真实的 dist / web-root / 资料库。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const FRONTEND = dirname(dirname(fileURLToPath(import.meta.url)))
const work = mkdtempSync(join(tmpdir(), 'build-trace-selftest-'))
const store = join(work, 'store')
const pending = join(work, 'pending')
const webRoot = join(work, 'web')

function run(script, args = [], env = {}) {
  return execFileSync(process.execPath, [join(FRONTEND, 'scripts', script), ...args], {
    cwd: FRONTEND,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function build(version) {
  run('build-release.mjs', [], {
    PUBLIC_OUT: join(work, 'dist'),
    DEBUG_OUT: join(work, 'packages'),
    APP_RELEASE: version,
  })
  return join(work, 'packages', version)
}

function lookup(release, script, line, column) {
  try {
    return {
      code: 0,
      out: run('debug-store.mjs', [
        'lookup', '--store', store, '--release', release,
        '--script', script, '--line', String(line), '--column', String(column),
      ]),
    }
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ''}${error.stderr ?? ''}` }
  }
}

const pkgScript = (pkgDir) => {
  const manifest = JSON.parse(readFileSync(join(pkgDir, 'manifest.json'), 'utf8'))
  const generated = Object.keys(manifest.generatedToSources).find(key => /desk-/.test(key))
  return { generated, manifest }
}

try {
  // 版本 A：正常上线
  const pkgA = build('release-a')
  const { generated: scriptA } = pkgScript(pkgA)
  // 公开包里不能有映射
  const publicFiles = execFileSync('find', [join(work, 'dist'), '-type', 'f'], { encoding: 'utf8' })
  assert.ok(!publicFiles.includes('.map'), '公开包出现了映射文件')
  assert.ok(!readFileSync(join(work, 'dist', 'index.html'), 'utf8').includes('sourceMappingURL'))

  run('publish.mjs', ['--public', join(work, 'dist'), '--web-root', webRoot, '--store', store, '--pending', pending, '--debug', pkgA])
  assert.equal(JSON.parse(readFileSync(join(webRoot, 'state.json'), 'utf8')).current, 'release-a')
  { const r = lookup('release-a', `/${scriptA}`, 1, 100); assert.equal(r.code, 0, `A 版本应能定位：${r.out}`) }

  // 版本 B：接收端不可写，网站仍上线
  const pkgB = build('release-b')
  const { generated: scriptB } = pkgScript(pkgB)
  mkdirSync(join(store, 'versions'), { recursive: true })
  const locked = join(store, 'versions')
  execFileSync('chmod', ['555', locked])
  try {
    run('publish.mjs', ['--public', join(work, 'dist'), '--web-root', webRoot, '--store', store, '--pending', pending, '--debug', pkgB])
  } finally {
    execFileSync('chmod', ['755', locked])
  }
  assert.equal(JSON.parse(readFileSync(join(webRoot, 'state.json'), 'utf8')).current, 'release-b')
  assert.ok(existsSync(join(pending, 'release-b')), 'B 版本应进入待交付队列')
  assert.equal(lookup('release-b', `/${scriptB}`, 1, 100).code, 3, 'B 版本资料缺失时应无法定位')

  // 回滚到 A：旧报告仍可查
  run('rollback.mjs', ['--to', 'release-a', '--web-root', webRoot])
  assert.equal(JSON.parse(readFileSync(join(webRoot, 'state.json'), 'utf8')).current, 'release-a')
  assert.ok(lookup('release-a', `/${scriptA}`, 1, 100).code === 0, '回滚后 A 仍应定位')

  // 打包下一版 C：队列中的 B 不受影响
  const pkgC = build('release-c')
  assert.ok(readFileSync(join(pending, 'release-b', 'sources', 'desk.js'), 'utf8').includes('北岭步道'))
  // 用 B 的脚本名覆盖 C 的场景：C 未交付，不能顶替 B
  const { generated: scriptC } = pkgScript(pkgC)
  assert.equal(lookup('release-c', `/${scriptC}`, 1, 100).code, 3, 'C 未交付应无法定位')

  // B 的正确行号：从 B 的 map 里取一个 desk.js 的生成位置
  const bManifest = JSON.parse(readFileSync(join(pending, 'release-b', 'manifest.json'), 'utf8'))
  const bDeskMap = JSON.parse(readFileSync(join(pending, 'release-b', 'maps', bManifest.generatedToSources[scriptB].map), 'utf8'))

  // 接收端恢复：重试沿用 B 的版本与内容
  run('debug-store.mjs', ['retry', '--store', store, '--pending', pending])
  assert.ok(!existsSync(join(pending, 'release-b')), 'B 交付成功后应出队')
  const b = lookup('release-b', `/${scriptB}`, 1, 300)
  assert.equal(b.code, 0, `B 重试后应可定位：${b.out}`)
  assert.match(b.out, /bulletin\.js:\d+:\d+|desk\.js:\d+:\d+/, 'B 应定位到发布版本源文件行号')
  assert.ok(bDeskMap.sources.length > 0, 'B 的映射应包含源文件')

  // 资料对不上：拒绝
  assert.equal(lookup('release-b', `/${scriptA}`, 1, 100).code, 3, '脚本与资料对不上应无法定位')
  assert.ok(lookup('release-a', `/${scriptA}`, 1, 100).code === 0, 'A 资料不受影响')

  // 同版本冲突交付：拒绝覆盖
  const tampered = join(work, 'tampered')
  execFileSync('cp', ['-r', pkgA, tampered])
  writeFileSync(join(tampered, 'sources', 'desk.js'), readFileSync(join(tampered, 'sources', 'desk.js'), 'utf8').replace('北岭', '南岭'))
  let conflict = 0
  try {
    run('debug-store.mjs', ['deliver', '--store', store, '--package', tampered])
  } catch (error) {
    conflict = error.status ?? 1
  }
  assert.equal(conflict, 1, '同版本内容不一致应拒绝交付')

  console.log('自检通过：上线、隔离、回滚、重试、冲突拒绝全部符合预期')
} finally {
  rmSync(work, { recursive: true, force: true })
}
