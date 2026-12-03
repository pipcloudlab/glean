# Glean Release Center

独立的本机发布控制台。构建统一在 GitHub Actions 执行；本工具负责固定来源、触发远端构建、跟踪结果、观察分发渠道并保存审计。配置、工作流输入和发布约束见 [GitHub Actions 使用说明](CLOUD-RELEASE.md)。

## 能力范围

- **发布总览**：本地仓库状态、GitHub 最近工作流、Release 列表与候选版本。
- **新建发布**：选择分支、版本和构建目标；服务端先比对远端与本地审阅过的发布契约文件及版本号，通过后才允许触发 GitHub Actions。
- **构建任务**：跟踪远端构建的 Jobs、步骤和产物；构建成功后可使用同次产物确认发布。
- **渠道分发**：只读观察 Microsoft Store、Docker Hub、NAS 包库存；生成不可执行的分发交接计划并导出 JSON；人工记录平台回执。
- **发布历史**：GitHub Release 只读列表与本机操作审计。

本工具不推 Tag、不创建 Release、不推送 Docker、不向商店上传，也不提供任意 Shell 或用户可配置的外部 API 地址。

## 启动

需要 Node.js 24+（使用内置 `node:sqlite`）。本工具使用自己的依赖目录，不影响应用侧 `better-sqlite3` ABI。

```sh
cd scripts/release-center
npm ci
npm run build
npm start
```

访问 [http://127.0.0.1:4318](http://127.0.0.1:4318)。开发模式使用 `npm run dev`，Vite 通过同一服务提供页面。控制台只监听本机回环地址，不要反向代理到公网或扩展为多人服务。

## 服务端配置

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `GLEAN_RELEASE_PORT` | `4318` | 监听端口，仅绑定 `127.0.0.1` |
| `GLEAN_RELEASE_DATA` | `~/.glean-release-center` | SQLite 与 WAL 的独立目录 |
| `GLEAN_RELEASE_GITHUB_TOKEN` | 未配置 | 服务端专用 fine-grained PAT；公开查询可不配置 |
| `GLEAN_RELEASE_STORE_ACCESS_TOKEN` | 未配置 | Partner Center Access Token；仅用于 GET 应用/提交查询 |
| `GLEAN_RELEASE_CLOUD_PUBLISH` | 关闭 | `1` 才允许使用已有构建产物触发正式发布工作流 |

Token 从服务进程环境读取，不接受浏览器提交，不返回浏览器，也不写入 SQLite。凭据轮换后重启服务即可。

## 安全边界

- HTTP 服务只监听 `127.0.0.1`，要求本机会话 Cookie、同源校验与写操作标识；拒绝跨站请求和伪造 Host。
- 触发构建前，服务端逐字节比对远端默认分支中的发布契约、工作流和本地审阅版本，并核对 root/core/Android 版本号；不一致直接拒绝。
- GitHub Run 通过固定工作流与固定 SHA 关联，重复或不匹配的来源要求人工核查，不自动重发。
- 渠道查询仅发送固定 URL 的 GET 请求；Store 凭据不进入返回体或导出计划。人工回执永远标记为平台未核实。
- 正式发布默认关闭；已完成的外部发布不能通过取消任务撤销。

## 验证

```sh
npm test
npm run typecheck
npm run build
npm run test:browser
npm audit
```

浏览器测试使用真实 HTTP/SQLite/React 与模拟 GitHub、渠道提供方边界，不会触发真实远端构建或渠道操作。渠道观察、分发计划与人工回执的外部平台状态仍以实际平台为准，工具不会推断审批或发布许可。

## English scope

A loopback-only maintainer console for Glean releases. It pins the reviewed source, dispatches GitHub Actions builds, tracks runs and artifacts, and records read-only channel observations plus non-executable handoff plans for Microsoft Store, Docker Hub and NAS. Publishing with verified build artifacts is explicitly gated and disabled by default. Tokens stay server-side; the console never pushes tags, creates releases, uploads Docker images or submits store packages. Channel observations and manual receipts are evidence only and never grant publishing approval.
