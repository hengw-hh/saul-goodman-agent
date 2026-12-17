# Better Call Saul — Saul Goodman AI Agent

基于 OpenClaw + 9Router 轻量化 Lab 架构打造的 **Saul Goodman（Jimmy McGill）** 独立自托管 Agent 项目。

继承了 `nori-lab`（Amadeus Home）的核心工程能力：
- **人格四件套与防走样红线**：[workspace-seed/](workspace-seed/)（`SOUL` / `IDENTITY` / `AGENTS` / `MEMORY` / `USER`），用正反例对照与合规边界约束角色，杜绝 AI 客服腔与出戏。
- **客户分级记忆插件（`@saul/plugin`）**：[plugins/saul/](plugins/saul/) 提供原生 `saul_remember` 工具，支持 Owner 私聊 `MEMORY.md`、群聊独立 `memory/sessions/*.md` 与公开 `USER.md` 严格隔离、原子写入、预算自动压缩、密钥/PII 过滤，以及基于 `TurnTrustRegistry` 的防 Prompt 注入守卫。
- **完全隔离的本地 Docker 运行环境**：默认端口为 **9Router `127.0.0.1:20138`**、**OpenClaw `127.0.0.1:18799`**（不与 `nori-lab` 的 `20128 / 18789` 冲突，可同时运行）。

---

## 目录结构

```text
saul-goodman-agent/
├── workspace-seed/              # Saul 人格四件套 + USER 模板（入 Git）
├── plugins/saul/                # 原生 OpenClaw 插件（saul_remember + 防注入守卫 + 技能）
├── scripts/
│   ├── init-saul.mjs            # 一次性本地初始化脚本（绝不覆盖已有文件）
│   ├── test-init-saul.mjs       # 初始化脚本单测
│   └── check-secrets.mjs        # 跨平台密钥防泄漏扫描
└── infra/
    ├── compose.yaml             # 9Router 0.6.1 + OpenClaw 2026.9.4 本地隔离编排
    ├── Dockerfile.openclaw      # 多阶段构建：编译打包 @saul/plugin 到 OpenClaw 镜像
    └── .env.example             # 环境变量占位模板
```

---

## 快速开始（本地启动 Saul Goodman）

### 1. 初始化本地配置与 Saul 工作区

```powershell
node scripts/init-saul.mjs --model saul-chat
```

脚本会在 Git 忽略的本地路径生成：
- `infra/.env`（随机生成 9Router 初始密码与 OpenClaw Gateway Token）
- `.local/openclaw.json`（最小工具集 + 启用 `saul` 插件 + Control UI）
- `.local/workspace/{SOUL,IDENTITY,AGENTS,MEMORY,USER}.md`（从 `workspace-seed/` 初始化）

### 2. 启动 9Router 并配置模型

```powershell
docker compose --env-file infra/.env -f infra/compose.yaml up -d nine-router
```

1. 打开 **http://127.0.0.1:20138**，用 `infra/.env` 中的 `NINE_ROUTER_INITIAL_PASSWORD` 登录。
2. 绑定你自己的模型提供商，创建一个名为 **`saul-chat`** 的模型别名或 Combo。
3. 生成一个 9Router API Key，写入 `infra/.env` 的 `SAUL_9ROUTER_API_KEY=` 字段。

### 3. 构建并启动 OpenClaw（Saul）

```powershell
docker compose --env-file infra/.env -f infra/compose.yaml up -d --build openclaw
```

打开 **http://127.0.0.1:18799**，填入 `infra/.env` 中的 `OPENCLAW_GATEWAY_TOKEN` 登录 Web Control UI，即可直接与 **Saul Goodman** 对话。

### 4. 关闭服务

```powershell
docker compose --env-file infra/.env -f infra/compose.yaml down
```

---

## 开发与校验

```powershell
corepack enable
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test
pnpm check:secrets
pnpm check:privacy
```

GitHub Actions（[.github/workflows/ci.yml](.github/workflows/ci.yml)）会在每次 `main` 推送和 Pull Request 自动执行上述全量门禁，并在涉及镜像/插件/配置变更时执行 `infra/Dockerfile.9router` 与 `infra/Dockerfile.openclaw` 构建干跑。
