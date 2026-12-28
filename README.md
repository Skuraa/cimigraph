# cimigraph

把代码仓库分析为节点、调用关系、社区和执行流程。知识库平台可以用一个知识库 ID 查询多个图谱，并按版本读取节点和边。企业 HTTP 服务、离线索引任务和本地代码分析工具可以独立运行。

[设计方案](docs/enterprise/design.md) · [OpenAPI 3.0](docs/enterprise/openapi.yaml) · [Kubernetes 部署](docs/enterprise/deployment.md) · [验证记录与基准](docs/enterprise/verification.md)

## 接入知识库

平台服务持有由管理员配置的 Bearer 令牌。只读令牌可以只授权指定知识库。以下示例假设已设置 API 根地址和令牌。

```sh
curl -fsS -H "Authorization: Bearer $TOKEN" \
  "$BASE_URL/api/v1/knowledge-bases/kb-demo/graphs?limit=50"
```

返回 `items` 和 `nextCursor`。每个图谱包含 `graphId`、`name`、`revision`、`lastCommit`、`indexedAt`、`stats` 和 `pages`。空库返回空数组。下一页传入 `cursor`。获取单图时在列表地址后加 `/{graphId}`，读取图数据时再加 `/pages/0?revision={revision}`。

知识库 ID 与图谱 ID 各支持 1 到 128 个 ASCII 字母、数字、下划线和连字符，点号只能出现在非首位。graphId 在整个服务中唯一。小图的更新和删除需先读取单图元数据并传回响应中的 ETag 作为 If-Match。读取数据页期间如返回 409，应重新读取元数据并从第 0 页开始。

## 本地运行

建议使用 Node.js 24.15 或更高的 24.x 版本、npm 和 Git。在仓库根目录执行。下面使用 SQLite 演示，不需要额外服务。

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

## 许可证

基于上游提交 `c69cae3f094c722d86dcc8f3edf67ea28bd4f788`。原作采用 [PolyForm Noncommercial 1.0.0](LICENSE)，[版权声明](NOTICE)随代码和镜像保留。用于商业场景前须另行确认授权。本仓库未发布到公共 npm，部署时从本仓库锁文件构建。
