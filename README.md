<div align="center">
  <img src="./client/desktop/icon.png" alt="Glean" width="104" />
  <h1>Glean（拾记）</h1>
  <p><strong>开源、自托管的知识库、每日记录与任务协作平台</strong></p>
  <p>统一知识树 · 富文本 / Markdown · 离线工作区 · AI 知识问答 · 任务与日记 · 多端协作</p>
  <p>
    <a href="./README.en.md">English</a> ·
    <a href="https://glean.pipcloud.cn/">官方网站</a> ·
    <a href="https://glean.pipcloud.cn/#/note/download">下载中心</a> ·
    <a href="./docs/tutorials/README.md">使用文档</a> ·
    <a href="./docs/tutorials/mcp.md">MCP 接入</a> ·
    <a href="./CHANGELOG.md">更新日志</a>
  </p>
</div>

<div align="center">

[![GitHub Release](https://img.shields.io/github/v/release/pipcloudlab/glean?display_name=tag&sort=semver)](https://github.com/pipcloudlab/glean/releases)
[![Docker Pulls](https://img.shields.io/docker/pulls/pipcloudlab/glean?logo=docker&logoColor=white)](https://hub.docker.com/r/pipcloudlab/glean)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](./LICENSE)
[![Node.js 24.22.1+](https://img.shields.io/badge/Node.js-24.22.1%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)

</div>

## 关于 Glean

Glean 将笔记、知识树、附件、每日记录、任务、AI 与协作权限放在同一套系统中。它可以运行在个人电脑、服务器或 NAS 上，数据由你自己管理，并通过 Web、桌面端和移动端访问。

> [!IMPORTANT]
> 升级前请备份数据库、附件和部署配置，并验证备份可以恢复。回滚应用或 Docker 镜像不会回滚数据库。公网部署应使用 HTTPS，并在首次登录后立即修改默认管理员密码。

## 核心能力

| 模块 | 说明 |
| --- | --- |
| 知识管理 | 无限层级知识树，混合组织文件夹、富文本、Markdown 和纯文本；支持拖拽、排序、收藏、标签、回收站与全文搜索。 |
| 编辑与阅读 | Tiptap 富文本与 CodeMirror Markdown 双编辑器，支持分屏预览、表格、代码块、KaTeX、Mermaid、大纲、批注和版本历史。 |
| 同步与离线 | 增量同步、保存回执、草稿恢复、冲突保护和离线工作区；联网后恢复同步，附件支持缓存校验与修复。 |
| AI 能力 | 支持 OpenAI 兼容接口、通义千问、Gemini、DeepSeek、豆包和 Ollama，可用于写作、总结、标签、Embedding 与知识库 RAG 问答。 |
| 每日记录与任务 | 日记、瞬间、心情、媒体、习惯、树形任务、看板、日历、甘特图、依赖、重复规则、提醒和模板。 |
| 附件与备份 | 文件中心、文件夹、标签、智能文件夹、回收站；支持本地磁盘、S3、Cloudflare R2、MinIO，以及邮件和 WebDAV 备份。 |
| 协作与分享 | 实时协同、工作区角色、目录 ACL、密码与有效期、访客评论、公开知识空间和划词批注。 |
| 开放与多端 | Web、Windows、macOS、Linux、Android、iOS 与 HarmonyOS 工程；提供 OpenAPI、TypeScript SDK、CLI、Webhook、插件和 MCP Server。 |

AI 知识库问答会先检索相关内容，再发送匹配片段，而不是每次把全部笔记交给模型。使用在线模型或 Embedding 服务时，相关文本会发送给你自行配置的服务商；敏感信息建议使用本地模型或避免明文保存。

## 界面截图

| 工作区总览 | 知识树与文档 |
| :---: | :---: |
| ![工作区总览](./docs/screenshots/desktop-overview.png) | ![知识树与文档](./docs/screenshots/desktop-knowledge-tree.png) |

| 富文本编辑器 | Markdown 分屏预览 |
| :---: | :---: |
| ![富文本编辑器](./docs/screenshots/desktop-editor.png) | ![Markdown 分屏预览](./docs/screenshots/desktop-markdown.png) |

| 移动端侧边栏 | 移动端笔记 |
| :---: | :---: |
| ![移动端侧边栏](./docs/screenshots/mobile-sidebar.png) | ![移动端笔记列表](./docs/screenshots/mobile-list.png) |

更多截图位于 [`docs/screenshots`](./docs/screenshots/)。

## Docker 快速部署

要求已安装 Docker Engine 与 Docker Compose v2。

```bash
git clone https://github.com/pipcloudlab/glean.git
cd glean
docker compose -f installer/docker/docker-compose.yml --project-directory . up -d
```

打开 `http://<服务器 IP>:3001`。

初始管理员账号：

```text
用户名：admin
密码：admin123
```

首次登录后请立即修改密码。查看状态和日志：

```bash
docker compose -f installer/docker/docker-compose.yml --project-directory . ps
docker compose -f installer/docker/docker-compose.yml --project-directory . logs -f --tail=200 glean
```

升级前先完成完整备份，然后执行：

```bash
docker compose -f installer/docker/docker-compose.yml --project-directory . pull
docker compose -f installer/docker/docker-compose.yml --project-directory . up -d
```

### HTTPS

已有 Nginx、Lucky 或 NAS 反向代理时，可以直接复用。新部署可使用内置 Caddy 模板，要求域名已正确解析、公网 80/443 端口可达，并使用 Docker Compose 2.24.4+。

在根目录 `.env` 中设置：

```env
GLEAN_DOMAIN=note.example.com
```

然后启动：

```bash
docker compose -f installer/docker/docker-compose.yml -f installer/docker/docker-compose.https.yml --project-directory . up -d
```

详见 [HTTPS 部署与验收](./docs/https-deployment.md)。

### 数据与配置

容器内持久化目录为 **`/app/data`**，默认使用 Docker 命名卷 `glean-data`。SQLite 数据库、附件、备份和自动生成的 JWT 密钥均位于该目录。

- 完整环境变量模板：[`configs/.env.example`](./configs/.env.example)
- 部署与 NAS 安装：[完整部署指南](./docs/deployment.md)
- 附件对象存储：[S3 / R2 / MinIO](./docs/object-storage.md)
- 远程备份：[WebDAV](./docs/webdav-backup.md) · [邮件 SMTP](./docs/backup-email-smtp.md)
- 在线升级与恢复：[Docker 更新说明](./docs/docker-online-update.md)

请将备份复制到独立磁盘或另一台设备。WebDAV 用于保存已完成的备份文件，不是实时同步或数据库运行目录。

## 客户端与 NAS

| 平台 | 获取方式 |
| --- | --- |
| Web / Docker | 推荐使用 Docker 部署，镜像支持 `amd64`、`arm64` 或多架构构建。 |
| Windows / macOS / Linux | 从 [Releases](https://github.com/pipcloudlab/glean/releases) 下载，或使用 `npm run electron:build` 自行打包。 |
| Android | 下载 Release APK，或在 `client/web/` 中使用 Capacitor 构建。 |
| iOS | 使用 Capacitor 工程与 Apple 签名，参见 [iOS 发布指南](./docs/iOS-Release.md)。 |
| HarmonyOS | 使用 DevEco Studio 打开 [`client/harmony/`](./client/harmony/)。 |
| 绿联 UGOS / 飞牛 fnOS | 使用 Releases 中的 `.upk` / `.fpk`（如提供），或通过 Docker 部署。 |
| 群晖、威联通、极空间等 | 使用 Docker Compose，并确保挂载 `/app/data`。 |

客户端可通过局域网 IP、IPv6 或 HTTPS 域名连接服务器。各平台实际安装包以 Releases 的资产列表为准。

## 本地开发

要求 **Node.js 24.22.1+（24.x）**、npm 和 Git；Electron 与原生依赖构建还需要对应平台的编译工具链。

```bash
git clone https://github.com/pipcloudlab/glean.git
cd glean
npm install
npm run install:all
npm run dev
```

也可以在两个终端分别启动：

```bash
npm run dev:backend
npm run dev:frontend
```

前端默认访问 `http://localhost:5173`，开发服务器会将 `/api` 和 `/ws` 代理到 `http://localhost:3001`。

常用命令：

```bash
npm run build:all          # 构建后端与前端
npm run electron:dev      # Electron 开发
npm run electron:build    # Electron 打包
```

运行测试：

```bash
cd core
npm test

cd ../client/web
npm run test:run
```

### 目录结构

```text
glean/
├── client/web/        # React Web 与 Capacitor 客户端
├── client/desktop/    # Electron 主进程与打包配置
├── client/clipper/    # 浏览器剪藏扩展
├── client/harmony/    # HarmonyOS ArkTS / ArkWeb 客户端
├── core/              # API、数据库、同步、后台任务及 SDK / CLI / MCP
├── docs/              # 部署、教程、架构与设计文档
├── scripts/           # 构建、迁移、测试与发布脚本
└── installer/         # Docker、NAS 与其他安装物料
```

## MCP 与开放能力

Glean MCP Server 可接入 Claude Code、Cursor、VS Code 等客户端，并在 Personal API Token 的授权范围内操作笔记、知识树、任务、文件和自动化能力。敏感写入需要预览、确认及并发版本校验。

- [MCP 中文安装教程](./docs/tutorials/mcp.md)
- [MCP English guide](./docs/tutorials/mcp.en.md)
- [glean-mcp 包说明](./core/glean-mcp/README.md)
- OpenAPI：服务启动后访问 `/api/openapi.json`

仓库开发约束见 [AGENTS.md](./AGENTS.md)。通用 AI 技能由独立 Skill Hub 维护，不再随本仓库的 `.claude/skills/` 或 `.agents/skills/` 目录分发；安装技能本身不会获得访问 Glean 数据的权限。

## 文档与反馈

- [使用与教程中心](./docs/tutorials/README.md)
- [ARM64 部署](./docs/deploy-arm64.md)
- [隐私策略](./docs/PRIVACY.md)
- [更新日志](./CHANGELOG.md)
- [GitHub Releases](https://github.com/pipcloudlab/glean/releases)
- [Issues 与功能建议](https://github.com/pipcloudlab/glean/issues)

欢迎提交 Issue 和 Pull Request。提交代码前请运行与改动相关的构建、lint 和测试，并在 PR 中说明验证范围。

## 当前边界

- SQLite 是当前默认且完整支持的生产数据库；PostgreSQL 适配和迁移仍在验证，尚未作为正式切换方案。
- Markdown 与富文本互转会保留主要结构，但复杂 HTML、扩展节点和第三方语法仍需人工检查。
- iOS、HarmonyOS 及部分 NAS 安装包受平台签名、架构和分发条件限制。
- 未签名或未公证的桌面安装包可能触发系统安全提示，请按对应平台教程处理。

## 致谢

Glean 基于 [nowen-note](https://github.com/cropflre/nowen-note)（GPL-3.0）二次开发，感谢原作者及所有开源依赖的贡献者。

## License

Glean 基于 [GNU General Public License v3.0](./LICENSE) 开源。

<!-- CHANGELOG:BEGIN -->
<!-- 详细版本记录请查看 CHANGELOG.md；README 仅维护稳定能力与近期重点增强。 -->
<!-- CHANGELOG:END -->
