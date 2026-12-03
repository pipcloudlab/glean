# OnlyOffice Document Server 部署（OPC 实测）

2026-12-03 在 OPC（`192.168.3.4`）完成 OnlyOffice Document Server 落地验证：
镜像已导入、容器健康、JWT 强制生效。本文记录实测结果与可复用的部署方法。

## 1. 实测结果

| 项 | 结果 |
| --- | --- |
| 镜像 | `onlyoffice/documentserver:latest`（构建于 2026-10-11，压缩 943 MB，本地 3.11 GB） |
| 容器 | `OnlyOffice`，`restart=always`，`0.0.0.0:8080->80/tcp`，`--shm-size=1g` |
| 健康检查 | `GET /healthcheck` → `200`，容器状态 `Up (healthy)`（启动约 20 秒） |
| api.js | `GET /web-apps/apps/api/documents/api.js` → `200` |
| JWT | 未携带 token 调 `POST /coauthoring/CommandService.ashx` 返回 `{"error":6}`（Invalid token），说明 `JWT_ENABLED=true` 生效 |
| 局域网 | Windows 侧访问 `http://192.168.3.4:8080/healthcheck` → `200` |
| 资源 | 宿主内存 7 G，容器常驻约 1 G；磁盘挂载在 `/home`（余量 104 G） |
| Glean 联调 | 迁移 v148 + `office_documents` 表已应用；签名 URL 下载空白 docx 返回 `200`（1920 字节，`PK` 头）；错误/过期签名 `403`；无 JWT 的配置接口 `401`；`/office/*` 页面 CSP 已含 `http://192.168.3.4:8080` |

## 2. 部署步骤

### 2.1 准备镜像

OPC 所在网络无法直连 Docker Hub / 常见镜像站（TLS 超时），因此镜像在能上网的机器上取好、
导出 tar 再 `docker load`。

有网络且能拉镜像的机器：

```bash
docker pull onlyoffice/documentserver:latest
docker save onlyoffice/documentserver:latest -o onlyoffice-documentserver.tar
```

无外网机器导入：

```bash
scp onlyoffice-documentserver.tar root@192.168.3.4:/home/
docker load -i /home/onlyoffice-documentserver.tar
docker tag onlyoffice-documentserver:latest onlyoffice/documentserver:latest
```

本次实际使用的是"镜像站 + HTTP 代理分片下载 + 拼装 docker-load tar"的方案
（`Drafts/onlyoffice-pull/pull_image.py`），逐层校验 sha256 后 `docker load`，
确认分层摘要与 Hub manifest 完全一致。

### 2.2 目录与密钥

```bash
mkdir -p /home/onlyoffice/{data,logs,lib,db}
openssl rand -hex 32 > /home/onlyoffice/jwt.secret
chmod 600 /home/onlyoffice/jwt.secret
```

### 2.3 启动容器

```bash
docker run -d --name OnlyOffice --restart always \
  -p 8080:80 \
  -e JWT_ENABLED=true \
  -e JWT_SECRET="$(cat /home/onlyoffice/jwt.secret)" \
  -e JWT_HEADER=Authorization \
  -v /home/onlyoffice/data:/var/www/onlyoffice/Data \
  -v /home/onlyoffice/logs:/var/log/onlyoffice \
  -v /home/onlyoffice/lib:/var/lib/onlyoffice \
  -v /home/onlyoffice/db:/var/lib/postgresql \
  --shm-size=1g \
  onlyoffice/documentserver:latest
```

等价 compose：

```yaml
services:
  onlyoffice:
    image: onlyoffice/documentserver:latest
    container_name: OnlyOffice
    restart: always
    ports:
      - "8080:80"
    environment:
      JWT_ENABLED: "true"
      JWT_SECRET: "${ONLYOFFICE_JWT_SECRET}"
      JWT_HEADER: "Authorization"
    volumes:
      - /home/onlyoffice/data:/var/www/onlyoffice/Data
      - /home/onlyoffice/logs:/var/log/onlyoffice
      - /home/onlyoffice/lib:/var/lib/onlyoffice
      - /home/onlyoffice/db:/var/lib/postgresql
    shm_size: 1g
```

### 2.4 验收

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/healthcheck    # 200
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/web-apps/apps/api/documents/api.js  # 200
curl -s -X POST http://127.0.0.1:8080/coauthoring/CommandService.ashx \
  -H 'Content-Type: application/json' -d '{"c":"getVersion"}'                # {"error":6}
```

`error:6` 是期望值：说明没有合法 JWT 的请求被拒绝。

## 3. 两种接入形态

**A. 内部直连（当前）**：Glean 与 OnlyOffice 同机，浏览器直接访问
`http://192.168.3.4:8080`，Glean 页面用 iframe 加载 `api.js` 与编辑器。

**B. 域名 + HTTPS 反代（外网/公网部署时）**：新增站点反代到 `127.0.0.1:8080`，
要求：

- 浏览器与 Glean 都能访问同一个 OnlyOffice 地址（不能一个内网一个外网）；
- 反代必须透传 `Host`、`X-Forwarded-*`，并放开 WebSocket（`/doc/*` 协同编辑依赖）；
- 若 Glean 走 HTTPS，OnlyOffice 也必须是 HTTPS，否则浏览器按混合内容拦截；
- 请求体上限放宽到 ≥ 100 MB（大文件上传）。

```nginx
server {
    listen 443 ssl;
    server_name office.example.com;
    client_max_body_size 100m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
    }
}
```

## 4. 与 Glean 对接的配置

Glean 后端新增 3 个环境变量（容器启动时注入，改完需重启后端容器）：

| 变量 | 必填 | 示例 | 说明 |
| --- | --- | --- | --- |
| `ONLYOFFICE_URL` | 是 | `http://192.168.3.4:8080` | 浏览器可见的 OnlyOffice 地址；用于加载 `api.js`、创建编辑器 iframe，并自动写入 CSP 的 `script-src`/`frame-src` |
| `ONLYOFFICE_JWT_SECRET` | 是（DS 开启 JWT 时） | `$(cat /home/onlyoffice/jwt.secret)` | 与容器 `JWT_SECRET` 完全一致；Glean 用它签发编辑器配置 token，同时作为文件/回调 URL 的 HMAC 密钥 |
| `GLEAN_PUBLIC_URL` | 建议 | `http://192.168.3.4:8001` | OnlyOffice 容器回连 Glean 的地址（回调与文档拉取）。不填则按请求 `Host` 推导，浏览器用 localhost 访问时会失效 |

```bash
# 以现有 Glean 容器为例（容器名/端口按实际部署调整）
docker update --restart always Glean
docker rm -f Glean
docker run -d --name Glean --restart always --network host \
  -e PORT=8001 \
  -e ONLYOFFICE_URL=http://192.168.3.4:8080 \
  -e ONLYOFFICE_JWT_SECRET="$(cat /home/onlyoffice/jwt.secret)" \
  -e GLEAN_PUBLIC_URL=http://192.168.3.4:8001 \
  <其余原有参数保持不变>
```

> 快速验证（不重建镜像）：Windows 侧 `cd backend && npm run build` 生成 `backend/dist/index.js`，
> 改名 `index.hardened.js` 后挂载覆盖容器内同名文件
> （`-v /path/index.hardened.js:/app/backend/dist/index.hardened.js:ro`）；
> 前端在本地 `npx vite build` 后把 `frontend/dist` 同步到容器挂载目录。
> 正式发版仍建议走 `scripts/release-gitea.sh` / 重建镜像。
>
> **注意**：bundle 方式携带了 v148 迁移，而旧镜像的启动哨兵
> `backend/dist/startup-check.js` 只支持到 v147，**重启容器会被 503
> `DATABASE_UPGRADE_REQUIRED` 拦截**。测试期可挂一个 `process.exit(0);`
> 的 shim 覆盖该文件；长期必须重建镜像，让 startup-check 一并更新。

对接后行为：

- 新建菜单出现「Word 文档（在线）」「Excel 表格（在线）」，生成的笔记 `note_type` 为
  `office-word` / `office-excel`；
- 点击树的 Word/Excel 节点或笔记列表条目会进入 `/office/<noteId>`，前端动态加载
  `${ONLYOFFICE_URL}/web-apps/apps/api/documents/api.js` 并挂载编辑器；
- 文档二进制保存在 `DATA_DIR/office/<noteId>.docx|xlsx`，元数据在 `office_documents` 表；
- 保存由 OnlyOffice 回调 `POST /api/office/callback/<noteId>` 完成，`revision` 自增，
  下次打开使用新的 `document.key`。

| 检查项 | 说明 |
| --- | --- |
| OnlyOffice 地址 | 浏览器与 OnlyOffice 容器必须能访问同一地址（不能一个内网一个外网） |
| JWT 密钥 | 两端必须一致；任一端变更后都要重启 |
| 回调地址 | 必须是 OnlyOffice 容器能访问到的 Glean 地址（当前 bridge 网络用宿主 IP） |
| 反向代理 | 若 Glean 走 HTTPS，OnlyOffice 也必须是 HTTPS，否则混合内容被拦截 |
| 移动端 | 未上 HTTPS 时 App WebView 需允许明文 HTTP |

### 前端 CSP 注意事项

`frontend/index.html` 内联了 `<meta>` CSP，浏览器会把它和响应头 CSP 取交集。
只改后端响应头不够，必须同时满足：

1. 后端把 `ONLYOFFICE_URL` 的源注入 HTML 的 `meta script-src`；
2. HTML 响应使用 `Cache-Control: no-store`，且不做 304 协商缓存，
   否则浏览器会复用旧 HTML，继续用没有 OnlyOffice 源的 CSP 拦截 `api.js`。

`/office/<noteId>` 这类新路由还需在 `frontend/src/lib/serverUrl.ts` 的
反代前缀识别正则中登记，否则会被误判为 basePath，导致 URL 变化但页面不渲染。

## 5. 运维

| 场景 | 做法 |
| --- | --- |
| 升级 | 新镜像 `docker load` → `docker rm -f OnlyOffice` → 同参数重新 `docker run`（数据在 4 个挂载卷里，不丢） |
| 备份 | `/home/onlyoffice/{data,db}` 打包即可；`jwt.secret` 单独备份 |
| 日志 | `/home/onlyoffice/logs`，容器内 `/var/log/onlyoffice` |
| 故障排查 | 先看 `docker logs OnlyOffice`，再查 `/var/log/onlyoffice/documentserver/converter/out.log` |
| 端口冲突 | 8080 被占用时改宿主机端口，同步修改 Glean 侧 OnlyOffice 地址 |

## 6. 已知限制

- 社区版（AGPL）默认限制同时编辑连接数（20 个并发连接 / 按文档），已确认接受。
- `latest` 未锁定具体版本号，生产环境建议固定为明确版本并记录摘要。
- 在线文档二进制目前只落本地磁盘（`DATA_DIR/office`），未接入 S3/对象存储与 Sync V2 多端同步；
  Windows 桌面端与 OPC 服务端之间需要通过备份/同步目录另行搬运。
