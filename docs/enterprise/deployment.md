# Kubernetes 部署与验收

知识库统一调度使用 [HTTP 任务队列和 Worker 部署](indexing.md)，准备好本页第 1 至 3 节的环境后使用 Worker 清单。生产用共享 PostgreSQL。每个 API 副本只保存连接池，可独立替换。SQLite 适用于本地演示。部署前确认集群上下文、镜像仓库和数据驻留要求。

## 1. 构建和发布

在仓库根目录执行。将 REGISTRY 设置为有权限的私有仓库路径，如 `registry.example.org/team/cimigraph`。节点和构建机的 CPU 架构需要匹配，跨架构时应分别验证原生解析器。示例用提交号作为唯一标签。

```sh
: "${REGISTRY:?set private registry path}"
export TAG="$(git rev-parse --short=12 HEAD)"
docker build -f Dockerfile.enterprise -t "$REGISTRY/api:$TAG" .
docker build -f Dockerfile.cli -t "$REGISTRY/cli:$TAG" .
docker push "$REGISTRY/api:$TAG"
docker push "$REGISTRY/cli:$TAG"
```

默认官方 Node 镜像无法访问时，可给两次构建追加 `--build-arg NODE_IMAGE=public.ecr.aws/docker/library/node:24-bookworm-slim`。生产发布应锁定已验证的镜像摘要并为命名空间配置私有仓库拉取权限。默认企业 API 无需 Node 原生解析器。CLI 镜像含分析引擎，Job 覆盖其默认命令，不会启动本地服务或 MCP。

## 2. 数据库和凭据

**旧版本升级到数据库结构 v2 时需安排维护窗口。** 先备份并验证可恢复性，排空索引任务，停止旧版 API、所有 Worker 和独立发布 Job。用新版本运行下方迁移，补齐新增表权限。页存储旧库另执行 `npm run migrate --prefix enterprise -- --backfill`。新 API 就绪后抽查图谱数、revision、页和影响查询，再启动同版 Worker。PostgreSQL 会调整外键并校验历史数据，SQLite 会在事务中重建旧表。大库需预留锁等待和磁盘空间。跨 v2 回滚需恢复升级前的数据库与镜像，不能仅回滚 Deployment。

准备专用数据库、具备建表建索引权限的迁移角色和运行角色。两个连接使用同一个 schema 和 search_path。每个 API 进程最多 10 条连接，为滚动更新的第 4 个副本、迁移、并行 Job 和运维预留连接。生产库应配置 TLS 并验证服务器证书、备份和恢复，按实际并发评估连接池与 WAL 空间。

初次部署可在同一受信环境里先以迁移角色运行 `npm ci --prefix enterprise` 和 `DATABASE_URL="$MIGRATION_URL" npm run migrate --prefix enterprise`。按以下示例设置运行角色的数据库权限。示例假定使用 public 和 cimigraph_app。

```sql
GRANT USAGE ON SCHEMA public TO cimigraph_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON cimigraph_graphs, cimigraph_pages,
  cimigraph_nodes, cimigraph_edges, cimigraph_links, cimigraph_sources,
  cimigraph_index_jobs, cimigraph_retired_indexes, cimigraph_versions,
  cimigraph_snapshot_reads, cimigraph_snapshot_claims,
  cimigraph_reports, cimigraph_results TO cimigraph_app;
GRANT SELECT, UPDATE ON cimigraph_index_limits TO cimigraph_app;
```

每个副本的 initContainer 也会幂等执行迁移，PostgreSQL 事务级 advisory lock 负责串行化。SQL 执行超时 30 秒，事务空闲超时 60 秒。大批量写入时应监测锁等待。

用密钥管理器将三个值写入仓库外、仅部署者可读的目录 `$SECRET_DIR`。两个 URL 文件各包含一个 PostgreSQL 连接串，文件末尾不要加换行。tokens 是 JSON 数组，每个令牌 32 至 256 个可打印非空格 ASCII 字符，建议用随机生成的高熵值。每个调用方单独发放令牌。下例只允许读取 kb-demo，请替换占位值。仅在平台需要通过 PUT 或 DELETE 写入时给相应服务配置 write=true。

```json
[{"token":"<replace-with-a-long-random-token>","knowledgeBases":["kb-demo"],"write":false}]
```

```sh
: "${SECRET_DIR:?set path outside this checkout}"
kubectl config current-context
kubectl create namespace cimigraph
kubectl -n cimigraph create secret generic cimigraph-db \
  --from-file=database-url="$SECRET_DIR/database-url" \
  --from-file=migration-url="$SECRET_DIR/migration-url"
kubectl -n cimigraph create secret generic cimigraph-auth \
  --from-file=tokens="$SECRET_DIR/tokens"
```

## 3. 上线 API

以下命令生成临时清单，保持源码中的示例镜像名不变。集群需支持 apps/v1、policy/v1 和 batch/v1。Pod 以 UID 1000 运行，根文件系统只读。三个副本可跨节点调度，PDB 要求自愿驱逐后至少两个副本可用。滚动更新需要额外一个副本的容量。

```sh
export RELEASE_DIR="$(mktemp -d)"
kubectl kustomize deploy/k8s | \
  sed "s|registry.example.com/cimigraph/api:1.0.0|$REGISTRY/api:$TAG|g" > "$RELEASE_DIR/api.yaml"
kubectl -n cimigraph apply --dry-run=server -f "$RELEASE_DIR/api.yaml"
kubectl -n cimigraph apply -f "$RELEASE_DIR/api.yaml"
kubectl -n cimigraph rollout status deployment/cimigraph-api --timeout=5m
kubectl -n cimigraph get pods,svc,pdb
kubectl -n cimigraph port-forward service/cimigraph 8080:8080
```

另开终端检查 `curl -fsS http://localhost:8080/readyz`。存活探针 `/livez` 只检查 HTTP 进程，就绪探针还会查询目录表。平台同集群地址为 `http://cimigraph.cimigraph.svc:8080`。未配置外部 Ingress。按现有集群策略限制流量到知识库服务、网关和数据库，跨信任边界通过 TLS 网关或服务网格访问。网关需转发 Authorization、ETag 和 If-Match，并配置请求大小和限流。

## 4. 发布一张或多张图

图谱发布统一走 [受管索引任务](indexing.md)：平台提交 `POST .../index-jobs`，由 [Worker 池](../../deploy/index-workers.yaml) 领取、构建并在发布事务内切换版本。一次性 Kubernetes Job 直接写库的旧入口已退役删除；如仍需离线导入未绑定的本地目录，可在受信环境运行 `npm run index --prefix enterprise -- KB_ID GRAPH_ID DIRECTORY`，它经过与受管路径相同的发布校验（归属、版本条件、受管图保护），但绕过队列并发控制，不应与受管图谱混用。

## 5. 验收与回退

```sh
curl -fsS -H "Authorization: Bearer $TOKEN" \
  http://localhost:8080/api/v1/knowledge-bases/kb-demo/graphs
```

确认两个 graphId、提交号、节点数和边数。按 [设计方案](design.md) 的读取顺序遍历所有页并核对计数。使用其他知识库的令牌应返回 403，未提供令牌应返回 401。在预发布环境执行滚动重启并持续从集群内通过 Service 读取同一版本。端口转发只指向单个 Pod，不能用来评估负载均衡。

- 观察 5xx、409、412、查询延迟、数据库连接和磁盘、索引时长、Pod 重启及 OOM。409、412 增多时优先检查重复调度与客户端重试。
- 令牌轮换时先同时配置新旧令牌，更新 Secret 后执行 `kubectl -n cimigraph rollout restart deployment/cimigraph-api`。调用方切换后移除旧令牌并再次滚动重启。
- 应用回滚用 `kubectl -n cimigraph rollout undo deployment/cimigraph-api`，检查 rollout status。已提交数据不会随镜像回滚。恢复图谱时用已知正确的 Git 快照重新发布，或按备份流程恢复 PostgreSQL。升级前先验证迁移向后兼容和恢复演练。

## 升级已有图谱

1. 备份数据库，暂缓发布，使用迁移账号执行迁移并按第 2 节授予新增表权限。请为节点、边和双向索引及 WAL 预留空间。
2. 在单独的运维任务中运行以下命令。每张旧图一次事务，从原始页重建索引，保留 revision，可重复执行。未完成时，涉及旧图的关系查询会返回 409，目录和分页可以继续读取。
3. 更新全部 API 和发布端，再恢复发布。旧 Job 如缺少原始行号基准，补建会保留页内数值，需要精确行号时用新 Job 重发。手动 PUT 按一基行号输入。

```sh
DATABASE_URL="$MIGRATION_URL" npm run migrate --prefix enterprise -- --backfill
```

## 原生只读查询

默认部署支持符号、上下文、调用、影响和路径查询，无需共享目录。启用 [15 个原生只读操作](query.md) 时先准备支持多节点读写、文件锁和内存映射的 PVC `cimigraph-snapshots`，验证所选存储支持嵌入式数据库并发只读打开。Job 以 UID 1000 写入，API 仅读。输入为受信任 Git 仓库的已提交 HEAD。快照模式拒绝符号链接、子模块和已提交的根索引目录。索引前确认没有私密历史或凭据。

保持第 1 至 3 节的环境变量。下列覆盖配置让 API 使用 CLI 镜像执行企业 HTTP 入口，迁移容器继续用 API 镜像。快照由 Worker 池写入同一 `cimigraph-snapshots` 卷，无需旧的一次性 Job。先检查生成的文件，再按既有部署流程应用。

```sh
kubectl kustomize deploy/k8s-native | \
  sed -e "s|registry.example.com/cimigraph/api:1.0.0|$REGISTRY/api:$TAG|g" \
      -e "s|registry.example.com/cimigraph/cli:1.0.0|$REGISTRY/cli:$TAG|g" > "$RELEASE_DIR/api.yaml"
```

- 只有需要读取原生结果的后端令牌才加入 `"engine":true`。同时限制 knowledgeBases 并设置 `"write":false`。这项权限包含读取源码。令牌更新后滚动重启 API。平台不得把原生令牌发给浏览器。
- Job 与 API 必须使用同一绝对路径 `CIMIGRAPH_SNAPSHOT_ROOT=/snapshots`。本地运行时先创建目录并构建 CLI。快照为每个版本保存一份 Git 仓库和原生索引。默认保留全文检索，可在索引命令后按需追加 `--pdg` 或 `--embeddings`，后者需准备相应模型。手动 PUT、补建和普通 Job 无法生成原生快照。
- API 每副本最多并行两个原生查询，单次 30 秒，结果最大 4 MiB。需要可写 /tmp。客户端应对 503 退避重试，按实际大图占用调整 CPU、内存、临时卷和终止宽限期。
- Worker 模式自动清理退役的受管快照。停发并排空查询后，按数据库所有图谱 metadata.snapshotId 与恢复策略核对保留集合，再清理过期或失败发布残留的 UUID 目录。备份和恢复须同时覆盖数据库和引用的快照卷。
- Web 部署时将同源 `/api/v1/knowledge-bases/` 在网关优先路由到 Service，避免落入本地 CLI 代理。对外只开放需要的路径，并在网关校验用户的知识库权限。

## 服务角色与统一编排

同一 API 镜像通过 `CIMIGRAPH_ROLE` 承担四种部署形态，路由与后台职责互不重叠：

| 角色 | 环境值 | 承载路由 | 后台职责 |
|---|---|---|---|
| 公共 API | `CIMIGRAPH_ROLE=api` | 唯一对外入口：认证、知识库权限、请求体限额、限流、错误映射、追踪 ID、SSE 透传 | 无（进程不加载 PostgreSQL、引擎或后台循环） |
| 查询服务 | `CIMIGRAPH_ROLE=query` | 图谱读取、查询、异步报告、原生只读工具 | 推进与清理异步影响报告 |
| 解析服务 | `CIMIGRAPH_ROLE=parser` | 图谱写入、links、index-jobs 提交/状态/取消/重试/事件流、index-source、index-limits | 回收已退役图谱版本 |
| 单进程 | `CIMIGRAPH_ROLE=all`（默认） | 全部路由 | 全部后台循环（历史行为） |

`api` 角色需要 `CIMIGRAPH_PARSER_URL`、`CIMIGRAPH_QUERY_URL` 与 `CIMIGRAPH_INTERNAL_TOKEN`（32–256 位可打印字符，且不得与任何业务令牌相同）。解析与查询服务必须配置同一 `CIMIGRAPH_INTERNAL_TOKEN`，并强制校验内部调用身份，客户端伪造 `x-cimigraph-internal` 头无效。不属于本角色的路由返回 404。查询服务在解析服务停机时继续回答已发布图谱；解析服务在查询服务停机时继续受理任务；公共 API 在任一后端不可达时对其路由返回 503、对另一侧继续服务。执行池仍由 [Worker 清单](../../deploy/index-workers.yaml)（或下方 Compose 的 `cimigraph-indexer`）承担，单副本单任务、子进程隔离。

可选查询缓存：查询服务设置 `CIMIGRAPH_REDIS_URL` 后，图谱查询结果按「知识库 + 快照（图与契约版本）+ 查询参数」为键缓存 30 秒。快照与查询结果在同一数据库读事务中解析，发布竞态触发重试而不是把新结果写进旧键。Redis 建连（含握手）等待上限 250 ms，每次读、写各 150 ms；超时丢弃连接，读回源、写失败不影响响应。重连由后续请求触发，退避由 250 ms 递增至最多 4 秒，不在后台持续重试。`CIMIGRAPH_REDIS_URL` 未设置时完全关闭，停机时统一释放缓存连接。

`CIMIGRAPH_MAX_ACTIVE_QUERIES` 限制每个查询副本同时运行的投影查询数，未设置时为 32。仅接受正安全整数，非法值会阻止查询服务启动。达到配额时返回 503；此项与原生查询及报告队列的配额独立。

集群内角色化部署使用 [deploy/k8s-roles](../../deploy/k8s-roles)：公共 API、查询与解析三个 Deployment 各自的 ClusterIP Service、独立的资源配额与滚动策略，API 进程不持有 `DATABASE_URL`，解析侧是唯一挂载来源 Secret 的 API 角色，`cimigraph-index-sources` 与 Worker 共享同一 Secret。

```sh
kubectl kustomize deploy/k8s-roles | \
  sed "s|registry.example.com/cimigraph/api:1.0.0|$REGISTRY/api:$TAG|g" > "$RELEASE_DIR/roles.yaml"
kubectl -n cimigraph apply --dry-run=server -f "$RELEASE_DIR/roles.yaml"
kubectl -n cimigraph apply -f "$RELEASE_DIR/roles.yaml"
kubectl -n cimigraph rollout status deployment/cimigraph-api
```

```sh
# 一键启动公共 API、两个内部角色、执行池与数据组件（Redis 需 --profile cache）。
# 仅 cimigraph-api 发布端口（默认 8080）；解析与查询只在 Compose 网络内可达。
CIMIGRAPH_API_IMAGE="$REGISTRY/api:$TAG" CIMIGRAPH_CLI_IMAGE="$REGISTRY/cli:$TAG" \
DATABASE_URL=... CIMIGRAPH_TOKENS=... CIMIGRAPH_INTERNAL_TOKEN=... POSTGRES_PASSWORD=... \
docker compose -f deploy/docker-compose.services.yaml --profile cache up -d
```

Compose 会在 PostgreSQL 就绪后运行一次 `node src/migrate.js`，成功后再启动内部角色。部署时应指定实际构建的镜像；数据库迁移可使用独立的 `CIMIGRAPH_MIGRATION_URL`。旧 Web 尚未迁移，不随这套 Compose 启动。

Helm Chart（[deploy/chart](../../deploy/chart)）用同一套镜像与角色交付完整升级路径：迁移由 pre-install/pre-upgrade Hook Job 独占执行，角色 Pod 滚动更新 `maxUnavailable: 0`（索引池 `maxSurge: 0`），`helm rollback` 只回退工作负载，不回退数据库结构。回滚前排空并停掉新写入者，确认旧版本兼容现有结构，否则按备份恢复方案处理。

```sh
helm template cimigraph deploy/chart            # 本地渲染检查（enterprise: npm run test:chart）
helm upgrade --install cimigraph deploy/chart \
  --set image.repository=$REGISTRY/cimigraph --set image.apiTag=$TAG --set image.cliTag=$TAG
```

角色化部署的对象存储选项与集群级验收（V10）尚未交付，见[交付记录](delivery-2026-12-29.md)。
