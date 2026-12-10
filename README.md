# 构建溯源审查台

登记构建产物溯源，核对编译版本中的依赖列表与签名摘要。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   ├── reporting.js          浏览器故障报告（随公开包发布，不含内部资料）
│   ├── scripts/build-release.mjs  公开包 + 内部排障包分开打包
│   ├── scripts/publish.mjs / rollback.mjs  上线与回滚
│   ├── scripts/debug-store.mjs    排障资料交付、重试与定位
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── web-root/                 本地上线目录（releases/<版本> + current 软链，运行时生成）
├── internal-debug-store/     内部排障资料库（运行时生成，已忽略）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 生产发布：公开包与内部排障包分开交付

`npm run build` 运行 `frontend/scripts/build-release.mjs`，一次产出两份互不混用的东西：

| 产物 | 位置 | 内容 | 交付对象 |
| --- | --- | --- | --- |
| 公开包 | `frontend/dist/` | 两个入口与运行所需 JS/CSS，**不含任何映射文件或 `sourceMappingURL`** | 公网静态服务器 |
| 内部排障包 | `frontend/debug-packages/<发布版本>/` | `manifest.json`、`maps/`、`sources/`、`release.txt` | 内部排障资料库 |

发布版本号由参与构建的源文件内容决定（`scripts/release-id.mjs`），相同源码重复构建得到同一
版本号；`APP_RELEASE` 可显式指定。页面 `<head>` 中的 `app-release` 即该版本号，浏览器报障时
一并上报。

内部排障包与公开包分别构建，但会逐字节校验运行文件一致，因此映射里的行号就是线上文件的行号。
公开包的 `vite.config.ts` 已固定 `sourcemap: false`；打包脚本还会再做一次兜底清理（删除 `*.map`、
抹掉 `sourceMappingURL`），所以即使有人手动改了配置并直接发布构建目录，访客请求 `*.map`
也只会得到 404。

### 上线与回滚

```bash
cd frontend
npm run build                     # 生成 dist/ 与 debug-packages/<版本>/
node scripts/publish.mjs          # 公开包原子切换到 ../web-root，再尝试交付排障包
node scripts/rollback.mjs         # 切回上一个发布版本（只动公开站点）
```

`publish.mjs` 先上线网站，再交付排障资料。内部接收端不可写时只把排障包**整包**复制进
`debug-packages/pending/<版本>/`，网站照常上线；接收端恢复后执行 `npm run debug:retry` 即可，
重试沿用包内原有的发布版本，与发布机后来打包的版本无关。

回滚只切换线上公开包。资料库按版本隔离保存，新旧报告各自按自己的发布版本查询。

### 值班定位

报告里应当有入口、发布版本、脚本地址与行列号。查询方式：

```bash
npm run debug:lookup -- --release <版本> --entry /desk.html \
  --script /assets/desk-xxxx.js --line 1 --column 300
```

输出 `源文件:行:列`。以下情况明确返回“无法定位”（退出码 3）：

- 该发布版本的排障资料尚未交付；
- 脚本不在该版本的映射清单里（报告与资料对不上）；
- 生成位置没有对应的源码行（例如落在依赖代码里）。

也可以先 `node scripts/debug-store.mjs ingest --file report.json` 接收报告，再
`npm run debug:lookup -- --report <报告ID>`。资料库默认在 `../internal-debug-store/`，
可用 `DEBUG_STORE` 或 `--store` 覆盖；浏览器上报地址用页面 `<meta name="error-report-endpoint">`
配置，未配置时报告只留在浏览器本地队列。

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 构建产物 | `artifact` | 构建产物 | 产物路径、编译版本、签名摘要 |
| 依赖清单 | `dep` | 依赖清单 | 包名、安装版本、许可类型 |
| 锁定文件 | `lock` | 锁定文件 | 文件路径、锁定算法、锁定版本 |
| 许可证审计 | `license` | 许可证审计 | 许可名称、使用范围、合规判定 |
| 漏洞记录 | `vuln` | 漏洞记录 | 漏洞编号、受影响包、严重等级 |
| 补丁管理 | `patch` | 补丁管理 | 补丁编号、目标版本、应用时刻 |
| 构建配置 | `config` | 构建配置 | 配置键、配置值、生效环境 |
| 流水线记录 | `pipeline` | 流水线记录 | 运行编号、触发人、执行时长 |
| 签名验证 | `sign` | 签名验证 | 签名对象、签名算法、验证结果 |
| 环境变量 | `env_var` | 环境变量 | 变量键、脱敏值、注入方式 |
| 镜像层 | `docker` | 镜像层 | 层摘要、创建指令、层体积 |
| 构建缓存 | `cache2` | 构建缓存 | 缓存键、命中次数、失效规则 |
| 回滚记录 | `rollback` | 回滚记录 | 回滚版本、原版本号、回滚原因 |
| 构建标签 | `tag` | 构建标签 | 标签名称、绑定提交、创建时刻 |
| 构建监控 | `monitor` | 构建监控 | 监控项、阈值、当前值 |
| 审计日志 | `audit` | 审计日志 | 操作人、操作名称、操作时刻 |
| 密钥扫描 | `secrets` | 密钥扫描 | 扫描对象、命中规则、处理方式 |
| 部署验证 | `deploy` | 部署验证 | 部署环境、验证脚本、通过标记 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `build-trace-desk:entries` 这一项，或调用 `resetModule(模块)`。
