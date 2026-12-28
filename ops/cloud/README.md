# 协作服务

宿主内嵌模式只需一个 SQLite 库。单独启动云服务时，Node.js 24 运行同一套账号、聊天、控制和文件接口。服务器不持有模型凭据明文，不调用模型。先在仓库根目录安装依赖。

## 在本机试用

需要备份或换服务器时，请看[服务器维护与迁机](MAINTENANCE.md)。独立维护程序和业务服务可分开启动，默认入口分别使用本机端口 3790 和 3788。

```powershell
npm.cmd run cloud
```

默认监听 `127.0.0.1:3788`，数据位于 `.local/cloud`。SQLite 仅供本机测试。开发者可用 `GET /healthz` 检查进程是否响应。这个接口不会证明数据库或备份可恢复。

## PostgreSQL 部署

可以通过 `MAXFO_DATABASE_URL` 指向专用数据库。也可设置 `MAXFO_CLOUD_DB=postgres` 并提供 PostgreSQL 的 `PGHOST`、`PGPORT`、`PGDATABASE`、`PGUSER`、`PGPASSWORD`。首次启动需建表权限。日常运行账号只需该表读写和标识列用到的序列权限。不要把凭据写进仓库。数据库跨机连接需在所用驱动中启用受信任的 TLS 验证。

| 变量 | 含义 |
| --- | --- |
| MAXFO_CLOUD_DATA | 持久化目录。独立服务的密文块在 objects 子目录，SQLite 测试数据库也放在这里 |
| MAXFO_CLOUD_HOST、MAXFO_CLOUD_PORT | 监听地址和端口。非回环地址要求 PostgreSQL 与 TLS 或专用内网代理 |
| MAXFO_TLS_CERT、MAXFO_TLS_KEY | 服务端证书链和私钥路径，同时设置 |
| MAXFO_CLOUD_PROXY | 仅内网受控反向代理设 1。代理需要终止 TLS、转发 WebSocket、关闭敏感头和请求正文日志 |
| MAXFO_ADMIN_IDS | 以逗号分隔的已核实系统管理员账号 ID。新注册用户没有自动管理员身份 |
| MAXFO_CLOUD_WORKERS | PostgreSQL 请求工作线程数，默认 4。每线程同时使用一条数据库连接 |

新服务器建议参考[服务器维护与迁机](MAINTENANCE.md)中的首次部署命令。脚本会为 PostgreSQL 创建独立的建库与业务账号。已用旧版部署的服务器保留原有角色和口令。附带的独立 HTTPS 网关只在显式执行 `publish` 时启动。

也可用本目录的 Compose 配置试部署单个云端实例。通过受保护的进程环境设置一次性的测试数据库口令 `MAXFO_PG_PASSWORD`，然后从仓库根目录运行下面的命令。该配置把服务端口映射到本机回环，数据库没有宿主端口。这个简化示例共用一个建库和运行账号。公开部署前应分开账号、启用外层 HTTPS、设置速率和磁盘上限、核实备份恢复。

```powershell
docker compose -f ops/cloud/compose.yaml up --build -d
docker compose -f ops/cloud/compose.yaml ps
docker compose -f ops/cloud/compose.yaml down
```

容器镜像包含服务代码。Compose 将数据库和密文分开放在两个命名卷中，维护程序另有备份卷。日常备份可在线进行。迁机请使用停写备份，切换后让旧机保持停写。恢复到隔离实例后检查对象完整性、会话撤销和控制记录的新旧，无法核实最新控制状态时不得接回共享出口。

## 请求和重连

Node 宿主通过 `createCloudClient(url)` 连接，远程 URL 使用 HTTPS。HTTP 的 `POST /api/cloud` 接受 JSON `{action,input}`，令牌使用 Bearer 请求头，返回 `{data}` 或 `{error}`。默认上限 8 MiB，文件按块上传。服务不接受来自网页的 Origin。WebSocket 路径为 `/api/events`，连接后第一帧发送 `{token}`。服务只推送 `ready` 和 `changed`，都要求客户端按授权和游标补读。HTTP 返回丢失时客户端抛出 `CLOUD_RESULT_UNKNOWN`，应按原请求编号查询结果。只有通知连接自动重连。

正式装配要求签名消息，宿主客户端在注册时创建身份密钥。无公钥的压测账户只允许用于隔离环境，需在构造测试服务时显式传入 `allowTestMessages: true`。服务启动命令和 HTTP 请求都没有该开关。

通过 PostgreSQL 运行时，同一请求使用一个 SERIALIZABLE 事务。同步 Store 调用在隔离的工作线程等待 SQL 回执，HTTP 主线程可并行处理其他请求。嵌套事务使用保存点。仅在数据库确认序列化失败或死锁回滚后重试。丢失提交回执时不自动重放。通知只在提交后发布。当前实时通知限定单进程，若要部署多个实例还需跨实例通知和重放演练。每次 Store 操作都会产生一次进程间消息和一次 SQL 请求，远程数据库的往返成本须实测。

## 检查

Windows x64 可在仓库根目录安装独立测试二进制。脚本用新建的 `.cache/cloud-test-*` 目录、随机账号和口令、临时端口运行一次本地集成测试，结束后停库并清理本次目录。不会读取现有 PostgreSQL 配置。

```powershell
npm.cmd install --prefix .cache/pgtest --no-save --ignore-scripts --no-audit --no-fund @embedded-postgres/windows-x64@19.0.0-beta.20
node ops/cloud/test-postgres.mjs
```

传入 `--database-only` 可以只测数据库并发与重启。参数 `--all` 将同一套临时 PostgreSQL 供仓库全部 Node 测试使用。其他平台可预先建立可丢弃的测试数据库，显式设置 `MAXFO_TEST_DATABASE_URL` 后执行 `node --test tests/cloud-server.test.ts`。不设置该变量时跳过 PostgreSQL 实库场景。开发机测试不能代替目标环境的容器、证书、断电恢复和容量测试。
