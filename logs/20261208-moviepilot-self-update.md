# 执行日志：MoviePilot 式单容器自更新（2026-12-08）

## 进展

- 方案定稿：哨兵容器收尾自替换（用户拍板"MoviePilot 原汁原味更新"）。
- 代码改造完成（Windows 侧 tsc 0 错误）：
  - `updater/docker.ts`：`runSentinelSwap`（docker:cli 懒拉取）、`updateRestartPolicy`、`getContainerByName`。
  - `updater/jobs.ts`：`SELF_UPDATE` 门控（生产/`docker-self-update`/显式 1；测试默认关）；`executeJob` 自替换分支（rename→create→哨兵→pending→exit）；`completePendingSelfReplace()`（60s 版本就绪重试 + 成功删回滚点/失败哨兵回滚并禁重启）；`APP_BASE_URL` 动态端口。
  - `updater/self-mode.ts`（新增）+ `updater/index.ts` 首行导入：独立 updater 进程强制双容器模式。
  - `routes/system-update.ts`：过程内化，删除 `callUpdater` HTTP 中转与 `UPDATER_URL/TOKEN`；`docker-self-update` 纳入托管；blocker 文案更新。
  - `index.ts`：serve 监听后 3s（unref）调 `completePendingSelfReplace()`。
  - `installer/docker/docker-compose.yml`：单容器挂 sock + state 卷，删 updater 服务。
  - `decisions/20261208-moviepilot-self-update.md`、`docs/docker-online-update.md`、教程三件（docker-deploy/https-deployment/.env.example）、`docker-compose.build.yml`、`scripts/tests/docker-https.test.mjs` 同步清理旧双容器描述。
- 交接单：`Drafts/handoff/pending-commit-20261208-2345-moviepilot-self-update.md`。

## 阻塞

- Windows 无法跑 updater 单测（unix socket EACCES），待 OPC `npm test` 验证。
- 生产迁移与端到端演练依赖 v1.0.10 构建发版。

## 风险

- 哨兵依赖宿主机能拉 `docker:cli` 镜像（已做懒拉取兜底；失败回退内联替换，但内联替换在自替换模式下有自停进程收尾问题——仅在哨兵失败+内联同时失败时出现，概率低，需演练验证）。
- 存量双容器部署未迁移前，升级到含本批代码的镜像会让 UI 更新流程切到进程内路径（docker-managed 无 sock 时会报明确 blocker，不破坏容器）。

## 建议动作

1. OPC 扫交接单 → 提交 → tsc/单测。
2. 构建 v1.0.10（镜像 push Gitea/Docker Hub + web-dist 资产）。
3. 生产迁移：加 sock + state 卷、`GLEAN_DEPLOYMENT_TYPE=docker-self-update`、删 glean-updater。
4. 演练：stable 完整自更新、dev 通道、版本校验失败回滚。
5. PM 回填 tasks.md / status-tracker。