# Kubernetes 部署与验收

[deployment.yaml](../../deployment.yaml) 部署 Web、API、图谱索引器、检索索引器、检索索引回收进程以及 PostgreSQL、Neo4j、Redis 和 Elasticsearch。`db-migrate` 是 API 的初始化容器。按清单开头的说明创建 Secret。已有集群请先阅读[更名、切换与回滚步骤](service-naming.md)，避免两套进程同时消费同一队列。

```sh
: "${REGISTRY:?set private registry path}"
# TAG 使用本次构建的唯一标签，避免复用节点上缓存的旧入口。
: "${TAG:?set release tag}"
for service in web api indexer db-migrate; do
  (cd "services/$service" && docker build -t "$REGISTRY/cimigraph-$service:$TAG" .) || exit 1
  docker push "$REGISTRY/cimigraph-$service:$TAG" || exit 1
done
```

将清单中四个应用镜像改为实际发布地址和标签。所有 `cimigraph-indexer` 引用应使用同一构建，包括可选的管理 Job。

| 进程 | 配置要点 |
|---|---|
| `cimigraph-web` | `CIMIGRAPH_UPSTREAM_URL=http://cimigraph-api:8080` |
| `cimigraph-api` | 配置权限、图数据库与查询缓存。在线代码检索使用 Elasticsearch，语义检索还需要设置模型地址和名称 |
| `cimigraph-graph-indexer` | Git 来源白名单与 API 一致。只给此进程挂载 Git 凭据和临时检出目录 |
| `cimigraph-search-indexer` | 使用与图谱索引器一致的图数据库，与 API 一致的 ES 目标和嵌入模型。按实际模型指定维度 |
| `cimigraph-search-index-gc` | 与检索索引器使用相同的 PostgreSQL 和 ES 目标 |
| `search-index-admin` | 从清单末尾单独提取 Job 示例，按操作设置唯一的 Job 名及参数，按需执行 |

`embedding:8000` 是示例地址，清单未部署模型服务。启用混合检索前先配置实际模型服务，设置 API 的 `CIMIGRAPH_EMBEDDING_URL` 和 `CIMIGRAPH_EMBEDDING_MODEL`，并在索引器和管理 Job 中配置同一模型。只使用图谱时可省略两个检索 Deployment、管理 Job 示例和专用 ES 资源。

首次部署执行以下命令。

```sh
kubectl apply -f deployment.yaml
kubectl port-forward service/cimigraph-web 14173:4173
```

`graph-indexer` 按提交号和解析设置判断是否需要构图，任务结束时清理临时目录。启用混合检索时，按需使用 `search-index-admin` 的 `init` 和 `enable <kb> --profile <id>` 初始化并启用目标知识库。`check <kb>` 可检查状态，`backfill <kb>` 可为已发布的受管图补登记构建任务。

## 1. 发布一张或多张图

图谱发布统一走 [受管索引任务](indexing.md)：平台提交 `POST .../index-jobs`，由 `graph-indexer` 领取、构建并在发布事务内切换版本。

## 2. 上线后的业务检查

通过统一入口读取一次目录：

```sh
curl -fsS -H "Authorization: Bearer $TOKEN" \
  http://localhost:14173/api/v1/knowledge-bases/kb-demo/graphs
```

空库测试从同一入口提交索引任务、轮询和订阅进度，核对任务最终成功、图谱可读、影响结果来自发布版本且源码读取入口返回 404。再更新已批准分支，验证下一次刷新。检查无令牌 401、跨知识库 403。端口转发只选单个 Pod，不可当负载均衡验收。监控 5xx、409、412、延迟、数据库连接、磁盘、任务时长和 Pod 重启。令牌轮换时同时保留新旧业务令牌，按实际 Secret 引用重启对应角色，待调用方换完再移除旧令牌。
