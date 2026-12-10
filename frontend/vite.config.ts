import { fileURLToPath, URL } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'

import { resolveReleaseId } from './scripts/release-id.mjs'

// 发布版本号在构建时注入页面，浏览器报障时随报告一起提交。
const release = resolveReleaseId()

/** 发布脚本可显式指定版本号（保证页面内版本与排障包目录一致）。 */
function readDefine(): { __APP_RELEASE__?: string } {
  const raw = process.env.__BT_DEFINE__?.trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw) as { __APP_RELEASE__?: string }
  } catch {
    return {}
  }
}

/**
 * 把发布版本写进页面 <meta>，值班人员无需打开控制台就能核对入口对应的版本。
 */
function releaseMetaPlugin(version: string): Plugin {
  return {
    name: 'build-trace-release-meta',
    transformIndexHtml(html) {
      return html.replace(
        '</head>',
        `  <meta name="app-release" content="${version}" />\n  </head>`,
      )
    },
  }
}

// 各页面从本地数据服务读取记录，入口位于 src/api/local-service.ts。
export default defineConfig({
  plugins: [vue(), releaseMetaPlugin(readDefine().__APP_RELEASE__ ?? release)],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  define: {
    // 发布脚本会把确定好的版本号经 __BT_DEFINE__ 传进来，保证页面内版本与目录名一致。
    __APP_RELEASE__: JSON.stringify(readDefine().__APP_RELEASE__ ?? release),
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    // 关掉自动打开页面：起服务时只打印地址，不拉起浏览器
    open: false,
    strictPort: false,
  },
  build: {
    outDir: 'dist',
    rollupOptions: { input: { app: 'index.html', desk: 'desk.html' } },
    // 生产包默认不生成 sourcemap。内部排障用的映射文件由
    // scripts/build-release.mjs 单独构建、单独交付，公开包永远拿不到。
    sourcemap: false,
  },
})
