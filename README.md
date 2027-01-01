# cimigraph

[Web](services/web) 通过同源 `/api/` 访问 [cimigraph-api](services/api)。API 负责鉴权、任务调度、图谱查询和在线代码检索。[db-migrate](services/db-migrate) 在 API 启动前初始化数据库。

[Node.js 索引镜像](services/indexer) 提供四个入口。`graph-indexer` 拉取 Git 并构建图谱，`search-indexer` 从已发布的图谱构建关键词和向量索引，`search-index-gc` 回收过期分区，`search-index-admin` 按需执行初始化、启停、检查和回填。首次部署见 [deployment.yaml](deployment.yaml)，已有集群升级前请看[服务更名与迁移说明](docs/enterprise/service-naming.md)。

把代码仓库分析为节点、调用关系、社区和执行流程。知识库平台可以用一个知识库 ID 查询多个图谱，并按版本读取节点和边。企业服务从受管 Git 来源构图，使用 Neo4j 保存图数据，使用 PostgreSQL 管理图谱目录和任务。

[企业版交付](docs/enterprise/enterprise-only.md) · [统一索引任务 API](docs/enterprise/indexing.md) · [方法影响分析与查询示例](docs/enterprise/query.md) · [大图报告与增量发布](docs/enterprise/large-impact.md) · [设计方案](docs/enterprise/design.md) · [OpenAPI 3.0](docs/enterprise/openapi.yaml) · [Kubernetes 部署](docs/enterprise/deployment.md) · [验证记录与基准](docs/enterprise/verification.md)

## 接入知识库

平台服务持有由管理员配置的 Bearer 令牌。可将只读令牌的访问范围限定到指定知识库。以下示例假设已设置 API 根地址和令牌。

```sh
curl -fsS -H "Authorization: Bearer $TOKEN" \
  "$BASE_URL/api/v1/knowledge-bases/kb-demo/graphs?limit=50"
```

返回 `items` 和 `nextCursor`。每个图谱包含 `graphId`、`name`、`revision`、`lastCommit`、`indexedAt`、`stats` 和 `pages`。空库返回空数组。下一页传入 `cursor`。获取单图时在列表地址后加 `/{graphId}`，读取图数据时再加 `/pages/0?revision={revision}`。

知识库 ID 与图谱 ID 各支持 1 到 128 个 ASCII 字母、数字、下划线和连字符，点号只能出现在非首位。graphId 在整个服务中唯一。小图的更新和删除需先读取单图元数据并传回响应中的 ETag 作为 If-Match。读取数据页期间如返回 409，应重新读取元数据并从第 0 页开始。

## 通过知识库服务发起索引

首次绑定、Git 推送、手动刷新和定时检查统一调用 `POST /api/v1/knowledge-bases/{knowledgeBaseId}/graphs/{graphId}/index-jobs`。图谱任务由 `graph-indexer` 执行，默认最多并行 2 个，同一图谱串行，按 jobId 查看进度。需要预先注册可信来源、开通 index 权限并启动 `graph-indexer`。已启用混合检索的知识库还需运行 `search-indexer` 和 `search-index-gc`。详见[接入和部署操作](docs/enterprise/indexing.md)。

## 修改一个方法会影响哪些代码

只读令牌可以查询知识库内的调用关系。已知方法及所属类时可直接调用。

```sh
curl -fsS "$BASE_URL/api/v1/knowledge-bases/kb-demo/impact" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"target":"calculateDiscount","className":"PricingService","maxDepth":3,"includeTests":true}'
```

结果按层给出调用方、文件、行号和路径证据。同名时先选择候选，再用 graphId、revision 与 targetUid 精确查询。Web 入口为 `/?view=impact&kb=kb-demo`，需配置同源 API 路由。跨仓契约和图谱查询见[查询指南](docs/enterprise/query.md)。

## 部署与验证

请参考[部署说明](docs/enterprise/deployment.md)和[测试指南](TESTING.md)。Web 默认打开知识库控制台，使用同源企业 API。
