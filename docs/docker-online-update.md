# Docker 在线升级

Glean 的 Docker 在线升级面向官方 `docker-compose.yml` 部署。v1.0.10 起采用 MoviePilot 式单容器自更新：主应用容器挂载 Docker Socket，更新逻辑进程内执行，不再有独立更新代理容器与共享密钥。

## 架构（v1.0.10+ 单容器自更新）

- `glean`：业务服务，挂载 `/var/run/docker.sock` 与 `glean-updater-state` 卷，自更新逻辑进程内执行。
- 哨兵容器 `glean-sentinel-self-replace`：一次性 `docker:cli` 容器（AutoRemove），由 Docker daemon 执行 `docker stop 旧 && sleep 3 && docker start 新`，解决自替换的收尾时序——主进程退出不影响收尾；镜像缺失时自动懒拉取。
- 更新任务状态与哨兵 pending 文件落在 `glean-updater-state` 卷（容器内 `/var/lib/glean-updater`），旧/新容器共享该卷完成交接。
- 更新逻辑只识别同时具有以下标签的唯一容器：
  - `com.glean.managed=true`
  - `com.glean.role=app`
  - `com.glean.project=glean`
  - `com.glean.instance=<实例标识>`
- 目标镜像仓库固定为 `pipcloudlab/glean`，API 不接受容器名、镜像仓库、挂载、环境变量、Shell 或 Docker Engine 参数。
- 部署类型 `GLEAN_DEPLOYMENT_TYPE=docker-self-update`；`updater/self-mode.ts` 使独立 updater 进程（git 历史中的双容器模式）保持旧行为，`GLEAN_SELF_UPDATE=0` 可整体回退。

## 启用（v1.0.10+ 单容器自更新）

1. 使用官方 compose 启动（主服务自动挂载 Docker Socket 与更新状态卷，默认开启在线升级）：

   ```bash
   GLEAN_IMAGE_TAG=v1.4.1 docker compose -f installer/docker/docker-compose.yml --project-directory . up -d
   ```

2. 登录管理员账号，打开「设置 → 关于 → 版本信息」。Docker 在线升级区域会显示部署类型、镜像 Tag、Digest、数据库 Schema 状态与最近更新任务。

主服务是唯一挂载 Docker Socket 的容器；哨兵容器（`glean-sentinel-self-replace`）为一次性 AutoRemove 容器，不在 `docker ps` 长期出现。不要给服务配置会绕过健康检查的公网入口。

## 升级流程

1. 管理员密码二次验证，获取 5 分钟 sudo 授权（交互头 `Glean-System-Update`）。
2. 校验最新稳定 GitHub Release、当前版本、数据库 Schema、Docker 架构、受管标签、磁盘空间和目标镜像。目标镜像的版本标签与内置版本环境变量必须同时匹配目标版本，并具有官方仓库 Digest；旧镜像缓存或缺失元数据会阻止升级。
3. 在旧容器仍运行时拉取目标版本镜像；拉取失败不会产生停机。
4. 自动创建完整备份，并重新计算 SHA-256 校验文件。
5. 管理员输入精确目标版本并确认迁移风险。
6. 旧容器改名保留为回滚点；按原端口、卷、用户环境变量、网络、资源限制和重启策略，使用已校验的不可变 Digest 创建新容器，哨兵容器完成 stop 旧/start 新（v1.0.10+ 详细时序见文末「单容器自更新升级流程」节）。
7. 新容器必须通过 Docker HEALTHCHECK、`/api/health`、`/api/version` 与连续稳定观察窗口。实际版本必须等于目标版本，数据库 Schema 与程序 Schema 必须是有效数字且相等；信息缺失或任何一次检查失败均不能算升级成功。
8. 成功后删除旧容器；失败时按回滚边界处理。

## 回滚边界

当前版本没有发布级、可机器校验的数据库迁移兼容元数据，也没有离线读取失败容器数据库的能力，因此自动回滚采取保守策略：

- 新容器尚未尝试启动时，允许恢复旧容器。
- 尝试启动过新容器后（包括启动请求报错），只允许在新服务返回目标版本、数据库迁移已完成且 Schema 不高于升级前旧程序支持的版本时回滚。旧程序支持的 Schema 必须在停机前读取并记录，不能用备份的版本推测当前数据库状态。
- 新服务不可达、版本或 Schema 信息缺失、迁移未完成或数据库已超出旧程序支持范围时，停止新容器，保留新旧容器及当前数据，拒绝自动启动旧程序。新容器无法停止或移除时，也禁止启动旧容器，避免同时写同一数据库。
- 升级前完整备份始终保留。
- 自动回滚不会覆盖当前数据库，也不会把“旧镜像已恢复”描述为“数据已安全回滚”。
- 若发生不可逆迁移，需要管理员先停止业务容器，再使用升级前备份执行人工数据恢复。
- 若备份目录与数据目录位于同一物理卷，界面会明确告警；生产环境应把 `BACKUP_DIR` 挂载到独立物理卷。

## 手动恢复

查看任务与容器状态（任务记录在主容器的 `/var/lib/glean-updater/jobs/`，也可在管理端「Docker 更新中心」查看）：

```bash
docker logs --tail=200 glean
docker ps -a --filter label=com.glean.project=glean
ls /var/lib/glean-updater/jobs/   # 容器内执行
```

若自动回滚被拒绝或失败，会保留名为 `glean-rollback-<任务前缀>` 的旧容器。先查看任务错误并确认所有相关容器已停止，备份当前完整数据目录；优先使用兼容当前数据库的新镜像恢复服务。只有确认旧程序兼容当前数据库，或已完成升级前完整备份恢复，才可恢复旧容器名称、网络并启动。恢复旧备份会回退其生成之后的数据，应先单独保留当前数据。不要直接重启旧容器，也不要修改 `schema_migrations` 的版本号绕过保护。

## 极空间等 NAS 面板手动升级

非托管 NAS 容器不经过上述更新代理，需在面板手动完成以下步骤：

1. 停止容器，备份原来映射到 `/app/data` 的完整目录，记录原挂载、端口与配置。
2. 拉取已发布的明确版本 `pipcloudlab/glean:v<版本号>`，核对镜像来源、架构和 Digest；仅重启旧容器不会换镜像。
3. 使用新镜像重建容器，保留原来的数据目录映射、端口与配置。
4. 启动后核对 `/api/version` 的 `appVersion`、`schemaVersion` 和 `codeSchemaVersion`，并确认笔记与附件正常，再确认升级完成。
5. 遇到“数据库版本高于当前程序支持”时，停止反复重启并改用兼容的新镜像；不要删除数据、降低数据库版本号或直接换回旧镜像。

### 启动时的版本提示

包含启动检查的新镜像会在打开业务服务前，以只读方式检查现有数据库。旧结构继续交给现有迁移链逐级升级，无需手工修改结构编号；版本编号是数据库结构编号，与应用版本号不同。

如果数据库来自更新的程序，原访问地址会显示“请升级服务端”，并提示保留、备份原数据目录后更新服务端镜像。此时容器只运行提示页，不开放业务读写，`/api/health` 返回 503，`/api/version` 返回实际程序和数据库结构版本，升级工具不能据此判定业务服务健康。进程保持运行，避免自身报错退出触发 Docker 重启策略；第三方工具主动执行的健康故障重启仍由其配置控制。

启动检查不会自动降级数据库，也不会覆盖数据或恢复旧备份。已发布的旧镜像不包含该提示，需要实际替换为包含此检查的新镜像；自行覆盖容器入口的部署也需保留官方启动检查。

## 本地源码构建

源码构建继续使用覆盖文件，不启用在线升级：

```bash
docker compose -f installer/docker/docker-compose.yml -f installer/docker/docker-compose.build.yml --project-directory . up -d --build
```

`.fpk`、`.upk`、桌面端本地服务和其他非托管部署不会显示不可执行的“立即升级”按钮，而是展示对应的应用中心或手动升级指引。

## docker run 纳管（非 compose 部署）

docker run 部署改为单容器自更新纳管：主容器挂 Docker Socket 与状态卷，通过环境变量
`GLEAN_DEPLOYMENT_TYPE=docker-self-update` 声明（缺省按 `/.dockerenv` 检测为
docker-unmanaged）。纳管契约（与 compose 部署共用同一发现逻辑）：

| 项 | 值 |
|----|----|
| 环境变量 | `GLEAN_DEPLOYMENT_TYPE=docker-self-update`、`GLEAN_IMAGE_TAG`/`GLEAN_APP_VERSION` 与镜像版本一致 |
| 挂载 | `/var/run/docker.sock`（必挂）、`glean-updater-state` 卷到 `/var/lib/glean-updater` |
| 标签 | `com.glean.managed=true`、`com.glean.role=app`、`com.glean.project=glean`、`com.glean.instance=<实例标识>` |

不再需要独立 updater 容器与 `GLEAN_UPDATER_URL/TOKEN`（v1.0.9 双容器时代的纳管
配置已废弃）。迁移与回滚命令见文末「单容器自更新升级流程」节的迁移小节。

## 双通道与启动自动检查（v1.0.9+）

- 通道：`GLEAN_UPDATE_CHANNEL=stable|dev`（默认 stable）。stable 取 GitHub 最新正式
  Release；dev 取最新 prerelease。管理端「Docker 更新中心」可查看通道与最新版本。
- 启动自动检查：`GLEAN_UPDATE_CHECK_ON_START=true`（默认开）。容器启动后异步执行，
  不阻塞业务；结果可通过 `/api/version` 的 `startupUpdate` 观察。
- 启动自动热更：`GLEAN_STARTUP_HOT_UPDATE=true`（默认开）。发现 web dist 新版本即按
  下方热更安全链替换，不重启容器；同版本重复应用为 no-op。

## web dist 热更新

web 静态服务每请求现读磁盘，热更新即改即生效、无停机：

1. 资产：发版产出 `glean-web-dist-<版本>.zip` + `.sha256`（`release-gitea.sh` 自动打包）。
2. 管理端「Docker 更新中心 → 热更新」上传资产，服务端校验资产名与目标版本匹配、
   sha256 校验、流式解压、旧 dist 备份、rename 原子交换；失败自动从备份恢复。
3. 替换后 `/api/version` 的 `frontendBuildId` 重置缓存，立即可见前端新构建。
4. 回滚：管理端「热更新回滚」从最近备份目录恢复旧 dist。

## 在线升级前置：镜像必须可拉取

更新代理预检会拉取目标镜像并校验其 RepoDigests（`pipcloudlab/glean@sha256:...`），因此
**在线整版升级要求目标镜像已发布到镜像仓库**；仅本地构建的镜像（`docker build` 后
`docker run`）没有仓库 Digest，预检会报拉的 404。发版流程需把镜像 push 到
Gitea 容器仓库（或 Docker Hub）后才能支持在线整版升级。

## 单容器自更新升级流程（v1.0.10+）

1. 管理员密码二次验证，获取 5 分钟 sudo 授权（交互头 `Glean-System-Update`）。
2. 预检（进程内）：校验最新 Release、当前版本、数据库 Schema、Docker 架构、受管标签、磁盘空间与目标镜像，并拉取目标镜像；失败不产生停机。
3. 确认迁移风险后创建任务：rename 旧容器为回滚点（保留原镜像）→ 用已校验 Digest 创建新容器（不启动）→ 哨兵容器 `docker stop 旧 && sleep 3 && docker start 新` → 写 pending 文件 → 主进程退出。
4. 新容器启动后 3 秒由启动钩子校验 `/api/version`（60s 就绪重试）：版本与目标一致、数据库 Schema 就绪 → 任务完成，删除回滚容器；校验失败 → 禁用自身重启策略，哨兵回滚到回滚容器并记录日志。
5. 成功后删除旧容器与哨兵容器；`glean-updater-state` 卷保留近况任务记录供管理端查看。

### 从双容器模式迁移（存量 docker run 部署）

```bash
# 1. 停止旧 updater 容器（保留镜像以便回滚）
docker stop glean-updater && docker rm glean-updater

# 2. 主容器重建：加 docker.sock 与 updater state 卷，改部署类型
docker run -d --name glean --restart unless-stopped \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v glean-updater-state:/var/lib/glean-updater \
  --network host -p 8001:8001 \
  -e GLEAN_DEPLOYMENT_TYPE=docker-self-update \
  -e GLEAN_IMAGE_TAG=v1.0.10 \
  --label com.glean.managed=true --label com.glean.role=app \
  --label com.glean.project=glean --label com.glean.instance=glean \
  pipcloudlab/glean:v1.0.10
```

回滚点容器（如 `Glean-prev-*`）确认升级成功后由任务自动清理，失败时保留供手动恢复。
