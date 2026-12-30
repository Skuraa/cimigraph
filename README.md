# cimigraph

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

首次绑定、Git 推送、手动刷新和定时检查统一调用 `POST /api/v1/knowledge-bases/{knowledgeBaseId}/graphs/{graphId}/index-jobs`。任务由受限 Worker 池执行，默认最多并行 2 个，同一图谱串行，按 jobId 查看进度。需要预先注册可信来源、开通 index 权限并启动 Worker。详见[接入和部署操作](docs/enterprise/indexing.md)。

## 修改一个方法会影响哪些代码

只读令牌可以查询知识库内的调用关系。已知方法及所属类时可直接调用。

```sh
curl -fsS "$BASE_URL/api/v1/knowledge-bases/kb-demo/impact" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"target":"calculateDiscount","className":"PricingService","maxDepth":3,"includeTests":true}'
```

结果按层给出调用方、文件、行号和路径证据。同名时先选择候选，再用 graphId、revision 与 targetUid 精确查询。Web 入口为 `/?view=impact&kb=kb-demo`，需配置同源 API 路由。跨仓契约和源码读取见[查询指南](docs/enterprise/query.md)。已有实例先[补建关系索引](docs/enterprise/deployment.md#升级已有图谱)。

## 本地运行

建议使用 Node.js 24.15 或更高的 24.x 版本、npm 和 Git。本仓库未发布到公共 npm，请在仓库根目录使用锁文件构建。下面使用 SQLite 演示，不需要额外服务。

```sh
npm ci --prefix enterprise
export CIMIGRAPH_DRIVER=sqlite CIMIGRAPH_SQLITE="$PWD/local.sqlite"
export BASE_URL=http://127.0.0.1:8080
export TOKEN="$(node -p 'crypto.randomUUID()')"
export CIMIGRAPH_TOKENS="[{\"token\":\"$TOKEN\",\"knowledgeBases\":[\"kb-demo\"],\"write\":true}]"
npm run migrate --prefix enterprise
node enterprise/src/server.js &
API_PID=$!
```

使用平台已有的图谱数据直接导入。单次请求上限为 8 MiB。

```sh
curl -fsS -X PUT "$BASE_URL/api/v1/knowledge-bases/kb-demo/graphs/billing" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"billing","nodes":[{"id":"p","label":"Function","properties":{"name":"pay"}},{"id":"s","label":"Function","properties":{"name":"send"}}],"relationships":[{"type":"CALLS","sourceId":"p","targetId":"s"}]}'
```

或用内置分析引擎索引一个本地 Git 仓库。分析器和 API 使用同一个数据库。重新执行同一个命令会更新同一张图谱。

```sh
npm ci --prefix cimigraph-shared
npm ci --prefix cimigraph
npm run index --prefix enterprise -- kb-demo orders /absolute/path/to/orders
curl -fsS -H "Authorization: Bearer $TOKEN" "$BASE_URL/api/v1/knowledge-bases/kb-demo/graphs"
kill "$API_PID"
```

## 本地 CLI 和可视化

```sh
npm ci --prefix cimigraph-web
npm run build:web --prefix cimigraph
node cimigraph/dist/cli/index.js analyze /absolute/path/to/repository --index-only
node cimigraph/dist/cli/index.js serve
```

本地工具默认使用 4747 端口，提供 Web 浏览器、查询、影响分析、增量索引、语义向量、Wiki 和可选的 MCP。企业 API 默认使用 8080 端口，单独部署，未向知识库调用方开放本地主机的文件系统或 MCP。更多分析引擎细节见 [引擎架构](ARCHITECTURE.md) 和 [运维手册](RUNBOOK.md)。

### 大图浏览

Web 默认在节点超过 25,000 个或边超过 50,000 条时暂停全图下载。在图谱区域点 **轻量图谱**，按社区浏览或直接搜索函数、方法和类。选择符号后，左侧显示谁调用它，右侧显示它调用谁。点击邻接符号可以继续追踪，箭头按钮可翻页和返回。也可以退出轻量模式，选择 **仍然加载图谱**。

在较小项目中也可用 `http://127.0.0.1:4747/?project=cimigraph&skipGraph=1` 进入选择页，将 cimigraph 替换为已索引的项目名。该视图连接本地分析服务。独立的企业 API 继续提供知识库目录和数据页。详见 [大图浏览设计](docs/enterprise/design.md#大图浏览) 和 [验证数据](docs/enterprise/verification.md#大图浏览验证)。

![轻量图谱展示 runGroupImpact 的调用方和被调用方](docs/enterprise/light-graph.png)
