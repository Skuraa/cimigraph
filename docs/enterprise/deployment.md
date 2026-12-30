# Kubernetes 部署与验收

新装只使用角色化入口：[Kustomize](#3-上线角色化服务) 或 [Helm](#helm-安装)，每个实例选择一种；本地可用 [Compose](#compose-安装)。真正上线前需在隔离环境完成安装、升级和回退。生产用共享 PostgreSQL，SQLite 仅用于本地。存量兼容部署先阅读[切换与回滚](#存量部署切换与回滚)。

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

默认官方 Node 镜像无法访问时，可给两次构建追加 `--build-arg NODE_IMAGE=public.ecr.aws/docker/library/node:24-bookworm-slim`。生产发布应锁定已验证的镜像摘要并为命名空间配置私有仓库拉取权限。默认企业 API 无需 Node 原生解析器。分析镜像含解析器，默认入口是企业服务。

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

Kustomize 和 Helm 使用外部 Neo4j，图存储连接由 `cimigraph-neo4j` Secret 提供。Kustomize 在应用清单前先由运维用同一 Neo4j 配置执行迁移并补齐授权，查询 Pod 的 initContainer 幂等复核，解析 Pod 和 Worker 不持有迁移凭据。Compose 由一次性迁移服务执行，Helm 由 Hook Job 执行。PostgreSQL 事务级 advisory lock 串行化迁移；SQL 执行超时 30 秒，事务空闲超时 60 秒。大批量写入时应监测锁等待。

从密钥管理器将数据库连接、业务令牌、独立内部令牌和[批准 Git 来源](indexing.md#本地启动与-k8s-发布)加载到仓库外的 `$SECRET_DIR`。两个 URL 文件和内部令牌文件末尾不要加换行。业务令牌 JSON 按调用方分开签发，并限制知识库和 `write`、`index`、`engine` 权限。令牌均须为 32 至 256 个可打印非空格 ASCII 字符，业务令牌不得与内部令牌相同。以下配置只适用于新命名空间；已有实例先盘点，勿覆盖其 Secret。

```sh
: "${SECRET_DIR:?set path outside this checkout}"
: "${NAMESPACE:?set a dedicated namespace for this instance}"
kubectl config current-context
kubectl create namespace "$NAMESPACE"
kubectl -n "$NAMESPACE" create secret generic cimigraph-db \
  --from-file=database-url="$SECRET_DIR/database-url" \
  --from-file=migration-url="$SECRET_DIR/migration-url"
kubectl -n "$NAMESPACE" create secret generic cimigraph-neo4j \
  --from-file=url="$SECRET_DIR/neo4j-url" \
  --from-file=password="$SECRET_DIR/neo4j-password"
kubectl -n "$NAMESPACE" create secret generic cimigraph-auth \
  --from-file=tokens="$SECRET_DIR/tokens"
kubectl -n "$NAMESPACE" create secret generic cimigraph-internal \
  --from-file=token="$SECRET_DIR/internal-token"
kubectl -n "$NAMESPACE" create secret generic cimigraph-index-sources \
  --from-file=sources="$SECRET_DIR/sources"
```

## 3. 上线角色化服务

[Kustomize](../../deploy/k8s-roles) 一次生成四个 Deployment（网关、解析、查询、索引执行池）和三个 ClusterIP Service，不另装独立 Worker。迁移和授权完成后再应用。先在同一命名空间准备 UID 1000 可写的 RWX PVC `cimigraph-snapshots`，验证卷支持文件锁和内存映射；索引池写入，查询服务以只读方式挂载。按资源预算预留滚动更新和快照空间。

```sh
export RELEASE_DIR="$(mktemp -d)"
kubectl -n "$NAMESPACE" get pvc cimigraph-snapshots
kubectl kustomize deploy/k8s-roles | \
  sed -e "s|registry.example.com/cimigraph/api:1.0.0|$REGISTRY/api:$TAG|g" \
      -e "s|registry.example.com/cimigraph/cli:1.0.0|$REGISTRY/cli:$TAG|g" > "$RELEASE_DIR/roles.yaml"
kubectl -n "$NAMESPACE" apply --dry-run=server -f "$RELEASE_DIR/roles.yaml"
kubectl -n "$NAMESPACE" apply -f "$RELEASE_DIR/roles.yaml"
for role in api parser query indexer; do
  kubectl -n "$NAMESPACE" rollout status "deployment/cimigraph-$role" --timeout=5m || exit 1
done
kubectl -n "$NAMESPACE" port-forward service/cimigraph-api 8080:8080
```

平台同集群访问 `http://cimigraph-api.<namespace>.svc:8080`。只为公共 API 配置外部 Ingress/Gateway，不暴露解析或查询服务。跨信任边界用 TLS，转发 Authorization、ETag、If-Match 和 Last-Event-ID。`/livez` 只检查 HTTP 进程；查询和解析的 `/readyz` 另查所需数据库结构。网关就绪不代表两个上游或执行池健康，需从网关执行下面的业务验证。

## 4. 发布一张或多张图

图谱发布统一走 [受管索引任务](indexing.md)：平台提交 `POST .../index-jobs`，由 [Worker 池](../../deploy/k8s-roles/indexer.yaml) 领取、构建并在发布事务内切换版本。

## 5. 上线后的业务检查

通过统一入口读取一次目录：

```sh
curl -fsS -H "Authorization: Bearer $TOKEN" \
  http://localhost:8080/api/v1/knowledge-bases/kb-demo/graphs
```

空库测试从同一入口提交索引任务、轮询和订阅进度，核对任务最终成功、图谱可读、影响结果来自发布版本且原生读文件成功。再更新已批准分支，验证下一次刷新。检查无令牌 401、跨知识库 403。端口转发只选单个 Pod，不可当负载均衡验收。监控 5xx、409、412、延迟、数据库连接、磁盘、任务时长和 Pod 重启。令牌轮换时同时保留新旧业务令牌，按实际 Secret 引用重启对应角色，待调用方换完再移除旧令牌。

## 升级已有图谱

1. 备份数据库，暂缓发布，使用迁移账号执行迁移并按第 2 节授予新增表权限。请为节点、边和双向索引及 WAL 预留空间。
2. 在单独的运维任务中运行以下命令。每张旧图一次事务，从原始页重建索引，保留 revision，可重复执行。未完成时，涉及旧图的关系查询会返回 409，目录和分页可以继续读取。
3. 更新全部 API 和发布端，再恢复发布。旧 Job 如缺少原始行号基准，补建会保留页内数值，需要精确行号时用新 Job 重发。手动 PUT 按一基行号输入。

```sh
DATABASE_URL="$MIGRATION_URL" npm run migrate --prefix enterprise -- --backfill
```

## 原生只读查询

角色化 Kustomize 和 Compose 的查询服务使用企业分析镜像；Helm 需显式启用 `snapshotStorage.nativeQuery=true`。只有查询服务读取快照，索引执行池写入同一共享卷；网关和解析 API 不挂载快照。通过公共 API 调用[源码读取工具](query.md)，不直连查询 Service。

- 仅给需要源码的可信后端令牌授予 `"engine":true`，并限制 `knowledgeBases`。只读调用方使用 `"write":false`。这项权限包含读取源码，不能把令牌交给浏览器。
- 查询和 Worker 必须使用同一绝对快照路径：Kustomize 默认 `/snapshots`，Compose 为 `/data/cimigraph`，Helm 可配置。仅受管索引任务生成快照，手动 PUT 和补建投影不会生成。输入为获批 Git 仓库的提交；快照模式拒绝符号链接、子模块和已提交的根索引目录。
- 查询每副本最多并行两个原生工作进程，单次 30 秒，结果最大 4 MiB，需要可写 `/tmp`。客户端应对 503 退避。快照保留、读租约与 v6 切换见[索引说明](indexing.md)。备份和恢复须同时覆盖数据库与引用的快照卷。
- Web 的同源 `/api/v1/knowledge-bases/` 必须路由到统一网关，不能整段转发给查询 Service，否则索引请求不会到达解析服务。平台网关仍须校验用户的知识库权限。

## 服务角色与统一编排

同一 API 镜像通过 `CIMIGRAPH_ROLE` 承担四种部署形态，路由与后台职责互不重叠：

| 角色 | 环境值 | 承载路由 | 后台职责 |
|---|---|---|---|
| 公共 API | `CIMIGRAPH_ROLE=api` | 唯一对外入口：认证、知识库权限、请求体限额、限流、错误映射、追踪 ID、SSE 透传 | 无（进程不加载 PostgreSQL、引擎或后台循环） |
| 查询服务 | `CIMIGRAPH_ROLE=query` | 图谱读取、查询、异步报告、原生只读工具 | 推进与清理异步影响报告 |
| 解析服务 | `CIMIGRAPH_ROLE=parser` | 图谱写入、links、index-jobs 提交/状态/取消/重试/事件流、index-source、index-limits | 回收已退役图谱版本 |
| 单进程 | `CIMIGRAPH_ROLE=all`（默认） | 全部路由 | 全部后台循环（历史行为） |

`api` 角色需要 `CIMIGRAPH_PARSER_URL`、`CIMIGRAPH_QUERY_URL` 与 `CIMIGRAPH_INTERNAL_TOKEN`（32–256 位可打印字符，且不得与任何业务令牌相同）。解析与查询服务必须配置同一 `CIMIGRAPH_INTERNAL_TOKEN`，并强制校验内部调用身份，客户端伪造 `x-cimigraph-internal` 头无效。不属于本角色的路由返回 404。查询服务在解析服务停机时继续回答已发布图谱；解析服务在查询服务停机时继续受理任务；公共 API 在任一后端不可达时对其路由返回 503、对另一侧继续服务。Kustomize、Helm 和 Compose 均包含索引执行池，单副本单任务、子进程隔离。

可选查询缓存：查询服务设置 `CIMIGRAPH_REDIS_URL` 后，图谱查询结果按「知识库 + 快照（图与契约版本）+ 查询参数」为键缓存 30 秒。快照与查询结果在同一数据库读事务中解析，发布竞态触发重试而不是把新结果写进旧键。Redis 建连（含握手）等待上限 250 ms，每次读、写各 150 ms；超时丢弃连接，读回源、写失败不影响响应。重连由后续请求触发，退避由 250 ms 递增至最多 4 秒，不在后台持续重试。`CIMIGRAPH_REDIS_URL` 未设置时完全关闭，停机时统一释放缓存连接。

`CIMIGRAPH_MAX_ACTIVE_QUERIES` 限制每个查询副本同时运行的投影查询数，未设置时为 32。仅接受正安全整数，非法值会阻止查询服务启动。达到配额时返回 503；此项与原生查询及报告队列的配额独立。

## Compose 安装

仅 `cimigraph-api` 发布端口（默认 8080）；解析与查询只在 Compose 网络内可达。先从密钥管理器配置 `DATABASE_URL`、`CIMIGRAPH_TOKENS`、`CIMIGRAPH_INTERNAL_TOKEN`、`POSTGRES_PASSWORD`、`CIMIGRAPH_NEO4J_PASSWORD` 和 `CIMIGRAPH_INDEX_SOURCES`。内置 PostgreSQL 地址使用服务名 `postgres`；可另设 `CIMIGRAPH_MIGRATION_URL`。不提供来源策略时默认拒绝所有 Git 来源，不阻止服务启动。

```sh
CIMIGRAPH_API_IMAGE="$REGISTRY/api:$TAG" CIMIGRAPH_ENGINE_IMAGE="$REGISTRY/cli:$TAG" \
  docker compose -f deploy/docker-compose.services.yaml up -d
```

必须提供已构建的 API 和企业分析镜像，否则 Compose 在渲染时拒绝继续。Compose 等 PostgreSQL 和 Neo4j 就绪后运行一次 `node src/migrate.js`，成功后启动解析、查询与索引器。查询服务根文件系统和快照卷只读，原生工作进程使用可写 `/tmp`。需要缓存时同时加 `--profile cache` 和 `CIMIGRAPH_REDIS_URL=redis://cache:6379`。旧 Web 不随 Compose 启动。不同实例使用独立的 Compose 项目名、端口、数据库和卷；不要让两套执行池连接同一队列。

## Helm 安装

[Chart](../../deploy/chart) 包含四个工作负载，不再应用 Kustomize 或独立执行池。预先准备第 2 节的 Secret 和快照 PVC；迁移由 pre-install/pre-upgrade Hook Job 执行。以下示例给已完成第 2 节的独立命名空间安装启用了原生读工具的实例：

```sh
helm template cimigraph-helm deploy/chart --set snapshotStorage.nativeQuery=true
helm upgrade --install cimigraph-helm deploy/chart -n "$NAMESPACE" \
  --set image.repository="$REGISTRY" --set image.apiTag="$TAG" --set image.cliTag="$TAG" \
  --set snapshotStorage.nativeQuery=true --wait
```

统一入口是 `cimigraph-helm-api` Service；不同 release 名只改变 Kubernetes 对象名称，不会自动隔离数据库、Secret 或 PVC。`helm rollback` 只回退工作负载，不回退数据库结构。

## 存量部署切换与回滚

旧 `deploy/k8s` 与 `deploy/k8s-native` 已移入 `deploy/compat/`，保留原资源身份，只给已在用的 `all` 模式维护或回退，不用于新装，也不与角色化清单混用。CLI 的本地或测试兼容入口不受此迁移影响；兼容模式的最终删除版本尚未确定。

1. **盘点归属。** 确认命名空间、发布工具、统一入口、Deployment、Service、PDB、定时与一次性 Job、所有消费同一数据库队列的 Worker、Secret 和快照 PVC。存量合并部署的 `Deployment/cimigraph-api`、`Service/cimigraph` 和 `PodDisruptionBudget/cimigraph-api` 可能与角色化 Pod 或路由发生重叠；Helm 用 release 名 `cimigraph` 时也可能与静态 Deployment 同名且 selector 不同。不要原地交替 apply 或强行接管 Helm 归属。
2. **先停写再迁移。** 暂停索引提交、Webhook 和定时调度，排空已受理的任务及原生查询，确认没有运行中的旧 Job 或发布进程，再停止旧 Worker 和旧写入 API。新旧执行器不能同时接管同一队列。Kustomize 和 Helm 的执行池采用 `Recreate`：同一 Deployment 更新时先退出旧版 Pod，索引执行会暂停，但已发布图谱仍可查询。该策略不协调不同 Deployment、release 或 Compose 实例，切换前仍必须排空。备份并验证数据库与快照卷可配套恢复，再执行迁移和授权。
3. **安装并切流。** 优先使用独立命名空间验证新入口，准备必要的 Secret 与含已有快照的可用卷。如果必须在同一命名空间替换，安排维护窗口，用原工具撤下冲突的旧 Deployment、Service 和 PDB，确认对象和旧 Pod 已退出，再应用一种新清单。独立命名空间切流后才用旧工具清理旧 Service/PDB；不要顺带清除仍引用的库与卷。先从新网关执行第 5 节检查，再恢复生产入口和调度。
4. **回滚顺序相同。** 先暂停流量、排空并停止新版执行器及写入角色，确认旧版本兼容当前 schema 和已发布数据，再恢复旧工作负载和入口。数据库结构不会因镜像或 Helm 回滚而撤销；不兼容时按已验证的数据库加快照备份一起恢复。v5/v6 不混用快照读取和清理方，见[索引说明](indexing.md)。

对象存储方案与集群级 V10 独立验收仍未完成，见[交付记录](delivery-2026-12-29.md)。
