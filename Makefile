.PHONY: install frontend build release publish rollback debug-retry debug-lookup selftest

install:
	cd frontend && npm ci

frontend:
	cd frontend && npm run dev

# 公开包 dist/ + 内部排障包 debug-packages/<版本>/
build:
	cd frontend && npm run build

# 打包并上线（先上线网站，再交付排障资料）
release: build
	cd frontend && node scripts/publish.mjs

# 切回上一个发布版本（只动公开站点）
rollback:
	cd frontend && node scripts/rollback.mjs

# 内部接收端恢复后，重试待交付队列
debug-retry:
	cd frontend && node scripts/debug-store.mjs retry

# 用法: make debug-lookup REL=<版本> SCRIPT=/assets/app-xxx.js LINE=1 COLUMN=300
debug-lookup:
	cd frontend && node scripts/debug-store.mjs lookup --release $(REL) --script $(SCRIPT) --line $(LINE) --column $(COLUMN)

selftest:
	cd frontend && node scripts/self-test.mjs
