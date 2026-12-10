/**
 * 浏览器故障报告
 *
 * 公开包里只带“报告”能力，不带任何排障资料：
 *  - 每条报告记录入口、发布版本、出错脚本地址与行列号；
 *  - 先写进 localStorage 队列，再尝试发送到内部接收端；
 *  - 接收端不可用时保留在队列里，下次打开或网络恢复后继续重发。
 *
 * 接收端地址可通过 <meta name="error-report-endpoint" content="/__debug/report"> 配置；
 * 未配置时不发送，只保留在本地队列（可用 window.__buildTraceReports 查看）。
 */

const QUEUE_KEY = 'build-trace-desk:error-reports'
const MAX_QUEUE = 100

function releaseOf() {
  const meta = document.querySelector('meta[name="app-release"]')
  if (meta?.content) return meta.content
  // 部分页面（如现场简报）的 meta 由构建插件注入，缺失时退回构建常量。
  return typeof __APP_RELEASE__ === 'string' ? __APP_RELEASE__ : ''
}

function endpointOf() {
  const meta = document.querySelector('meta[name="error-report-endpoint"]')
  return meta?.content?.trim() ?? ''
}

function readQueue() {
  try {
    const raw = localStorage.getItem(QUEUE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeQueue(queue) {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue.slice(-MAX_QUEUE)))
  } catch {
    /* 本地存储不可用时放弃排队，报告仍会在内存里 */
  }
  try {
    window.__buildTraceReports = readQueue()
  } catch {
    /* ignore */
  }
}

/** 从堆栈里找最外层脚本的位置；拿不到时退回 error.filename。 */
function scriptPosition(error) {
  const stack = String(error?.stack ?? '')
  const candidates = stack
    .split('\n')
    .map(line => line.match(/((?:https?:\/\/[^\s)]+)?\/[^\s()]*?\.(?:m?js))(?::(\d+))?(?::(\d+))?/i))
    .filter(Boolean)
    .map(match => ({ script: match[1], line: Number(match[2]) || null, column: Number(match[3]) || null }))
  const fromStack = candidates.find(item => item.script && !item.script.includes('reporting'))
  if (fromStack) return fromStack
  if (error?.filename) {
    return {
      script: String(error.filename),
      line: Number.isFinite(error.lineno) ? error.lineno : null,
      column: Number.isFinite(error.colno) ? error.colno : null,
    }
  }
  return { script: '', line: null, column: null }
}

export function buildReport(error, { message } = {}) {
  const position = scriptPosition(error ?? {})
  return {
    release: releaseOf(),
    entry: location.pathname,
    script: position.script,
    line: position.line,
    column: position.column,
    message: message ?? String(error?.message ?? error ?? '未知错误'),
    stack: String(error?.stack ?? ''),
    occurredAt: new Date().toISOString(),
  }
}

/** 记录一条报告：入队并尽力发送。 */
export function reportError(error, extra) {
  const report = buildReport(error, extra)
  writeQueue([...readQueue(), report])
  void flushReports()
  return report
}

async function send(report) {
  const endpoint = endpointOf()
  if (!endpoint || typeof navigator === 'undefined' || !navigator.sendBeacon) return false
  try {
    return navigator.sendBeacon(endpoint, new Blob([JSON.stringify(report)], { type: 'application/json' }))
  } catch {
    return false
  }
}

/** 把本地队列里的报告按顺序重发；发送成功才出队。 */
export async function flushReports() {
  const queue = readQueue()
  if (!queue.length) return { sent: 0, pending: 0 }
  const remaining = []
  let sent = 0
  for (const report of queue) {
    if (await send(report)) sent++
    else remaining.push(report)
  }
  writeQueue(remaining)
  return { sent, pending: remaining.length }
}

export function installErrorReporting() {
  if (typeof window === 'undefined') return
  window.addEventListener('error', event => {
    // 资源加载失败的 error 事件没有 error 对象，按消息记录
    reportError(event.error, event.error ? undefined : { message: event.message || `资源加载失败: ${event.target?.src ?? ''}` })
  })
  window.addEventListener('unhandledrejection', event => {
    reportError(event.reason)
  })
  window.addEventListener('online', () => {
    void flushReports()
  })
  void flushReports()
}

installErrorReporting()
