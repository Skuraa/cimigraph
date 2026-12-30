# 知识库代码影响分析

知识库平台已有的模型或业务代码负责从当前文件、选中方法或对话中确定目标，cimigraph 用 HTTP 返回可引用的符号、文件和依赖路径。无需启动 MCP 服务。只输入“修改这个方法”且没有编辑器位置或符号名时，平台需要先取得目标，不能猜测。

当快速查询返回 truncated 时，使用 [异步影响分析](large-impact.md) 按快照分批遍历。已完成报告支持游标翻页。

## 修改这个方法，会涉及哪些代码

以下示例使用 [端到端测试](../../enterprise/test/native.e2e.js) 的 TypeScript 代码。示例知识库为 shop，图谱使用 orders。路径和 ID 换成实际值。先通过只读令牌搜索。

```sh
KB="$BASE_URL/api/v1/knowledge-bases/shop"
curl -fsS "$KB/symbols/search" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"query":"calculateDiscount","kind":"Method","exact":true}'
```

返回的 items 包含 graphId、revision、id、className、filePath 和可用的行号。选择 PricingService 的实现，保留它的图谱和版本。平台调用时优先传入 `{"graphId":"orders","revision":"<返回的 revision>","targetUid":"<返回的 id>","includeTests":true}`。已知名称和类时也可以一步查询。

```sh
curl -fsS "$KB/impact" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"target":"calculateDiscount","className":"PricingService","filePath":"src/pricing.ts","direction":"upstream","maxDepth":3,"includeTests":true}'
```

该测试仓库得到 2 个直接影响、2 个间接影响、共 4 个文件。生成回答时可引用下面的证据。

| 层级 | 文件与方法 | 依据 |
|---|---|---|
| 1 | src/order.ts 第 2 行的 priceOrder | 直接调用折扣计算 |
| 1 | test/pricing.test.ts 第 2 行的 testDiscount | 直接验证折扣结果 |
| 2 | src/checkout.ts 第 2 行的 checkout | 调用 priceOrder |
| 3 | src/controller.ts 第 2 行的 submitOrder | 调用 checkout |

同名 FreightService 的 freightQuote 不在结果中。建议先检查订单价格的计算和测试，再验证从提交订单到结算的链路。静态依赖表示可能受影响，不能据此断定所有调用方都必须修改。动态分派、反射、未建模的服务调用和索引缺口可能漏报。

![浏览器中按层查看影响](impact.png)

Web 首页可进入方法影响分析，或打开 `/?view=impact&kb=shop`。原有完整图和轻量图仍可使用。企业视图仅请求搜索和影响分析，默认每层显示 20 条。生产网关将同源的 `/api/v1/knowledge-bases/` 转发到企业 API，其余页面交给 Web。建议由网关按已认证用户授权并代填只读凭据。临时调试可在页面输入限域令牌，页面仅保存在内存中。不要把令牌放入链接。Web 镜像自带两种代理凭据模型：默认在代理层校验并剥离 `CIMIGRAPH_SERVE_AUTH_TOKEN`（后端为无鉴权的本地 serve）；面向企业网关时设置 `CIMIGRAPH_PROXY_FORWARD_AUTH=1`，浏览器令牌经 Authorization 原样透传，由网关自行校验与拒绝，两种模型互斥且不能与 `CIMIGRAPH_MCP_AUTH_TOKEN` 叠加。开发时可用 `CIMIGRAPH_KB_UPSTREAM_URL=http://127.0.0.1:8080 npm run dev --prefix cimigraph-web`。

## 通用查询协议

[OpenAPI](openapi.yaml) 中以下操作都用 POST 和 JSON，查询请求体最大 64 KiB。路径前缀为 `/api/v1/knowledge-bases/{knowledgeBaseId}`，也可加 `/graphs/{graphId}` 限定单图。请求体 graphId 与路径必须一致。普通只读令牌即可使用。

| 操作 | 参数示例 | 范围 |
|---|---|---|
| symbols/search | `{"query":"discount","limit":20}` | 默认名称子串匹配，exact 为真时忽略大小写精确匹配。可选 kind、filePath。默认包含测试 |
| impact | `{"targetUid":"...","maxDepth":3}` | 默认 upstream 找依赖者，downstream 找依赖项。深度 1 至 8。可选 relationTypes 数组和 minConfidence |
| context | `{"target":"priceOrder"}` | upstream 和 downstream 各一层 |
| callers、callees | `{"target":"priceOrder"}` | 分别返回一层调用方或被调用方 |
| trace | `{"from":"submitOrder","to":"priceOrder"}` | 默认顺 CALLS 查 5 层，返回 found 和 path。支持 fromUid、toUid、fromFile、toFile、toGraphId |

- 调用方分析可用 target、targetUid、filePath、className 和 kind 定位，兼容 target_uid 和 file_path。同名返回 HTTP 200、status=ambiguous、field 和最多 30 个 candidates。按需用 symbols/search 翻页。无目标返回 404。每个节点以 graphId 和 id 联合识别。新索引的查询结果行号从 1 开始，手工 PUT 也按 1 起算。
- `communities` 列出引擎社区（大图首屏用）：按名称排序返回 `{snapshot, items, hasMore}`，每项含 graphId、revision、id、name（heuristicLabel 优先）与可选 symbolCount/cohesion；支持 graphId/revision/snapshot 限定与 limit/offset 翻页。成员用 `neighbors` 传该社区 uid（MEMBER_OF 边，方向为入）按需展开。
- impact 和 context 默认跟踪 CALLS、IMPORTS、EXTENDS、IMPLEMENTS、METHOD_OVERRIDES、METHOD_IMPLEMENTS、INJECTS 和 ADVISED_BY。纯函数调用分析可指定 `"relationTypes":["CALLS"]`。缺失置信度的边也会被保留。遍历、邻域（neighbors）与符号搜索默认跳过测试文件，传 includeTests=true 可包含测试。测试文件按路径和命名规则识别。
- 按最短层级去重，byDepth 中的 via 指向上一层，relationType 和 confidence 描述该步证据。一个符号只保留一条到达路径。directCount、indirectCount、impactedCount、byDepthCounts 和 fileCount 统计已遍历的结果，不受翻页影响。impactedFiles 按图谱和文件去重。
- limit 默认 30，最大 200，offset 从 0 开始。分层列表对每层分别切片，hasMore 表示仍有符号，hasMoreFiles 单独表示还有文件。翻页保留原参数和响应的 snapshot，递增 offset。trace 返回一条路径。限定单图可传 revision。409 时刷新图谱和候选，历史图尚未建立查询索引时先执行补建。
- 每次遍历最多处理 2,000 条匹配边，每层最多展开 32 张图。truncated 或 staleLinks 会使 partial 为真，此时不要声称结果完整。指定的深度也是分析边界。即使 partial 为假，也只代表完成了指定范围内的静态遍历。

## 多仓库调用

不指定 graphId 时在库内查找目标。跨图遍历另需 `crossRepository:true`。按服务契约显式连接使用方与提供方，避免把同名函数误连。建议由 CI 或知识库服务从接口目录解析双方的实际 UID 与版本后同步。以下 PUT 需要写权限，按使用方**全量替换**，空数组清空，最多 500 条，最大 1 MiB。

```sh
curl -fsS -X PUT "$KB/graphs/web/links" -H "Authorization: Bearer $WRITE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"revision":"<web版本>","links":[{"sourceId":"<请求函数UID>","targetGraphId":"orders","targetId":"<submitOrder的UID>","targetRevision":"<orders版本>","contract":"POST /order"}]}'
```

从 orders 的 calculateDiscount 向上追踪到第 4 层时，可以沿 CONTRACT 边到达 web。反向查路径可以从 web 使用 trace，传 toGraphId=orders。只有当前知识库的版本匹配契约可以参与遍历。任一端重发后旧契约失效，遇到旧边会标记 staleLinks。删除图谱会级联删除相关契约。未登记的跨仓关系无法发现，每次发布后应重新同步。

## 需要原生引擎的分析

在 [快照部署](deployment.md#原生只读查询) 下，对获授权的服务开放 `POST $KB/graphs/{graphId}/tools/{operation}`，也可使用 `$KB/tools/{operation}` 并在请求体指定 graphId。响应含 knowledgeBaseId、graphId、revision、engine=native 和原始 result。工具的业务错误和降级说明保留在 result.error、status、warning 或 note，调用方应检查。示例查询原生风险和流程证据。

```sh
curl -fsS "$KB/graphs/orders/tools/impact" -H "Authorization: Bearer $ENGINE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"target":"calculateDiscount","file_path":"src/pricing.ts","direction":"upstream","includeTests":true}'
```

| 原生操作 | 请求体示例 | 功能 |
|---|---|---|
| impact | 见上例 | 原生影响、风险、流程与证据质量 |
| context | `{"name":"priceOrder"}` | 符号上下文 |
| trace | `{"from":"submitOrder","to":"priceOrder"}` | 调用路径 |
| query | `{"search_query":"priceOrder"}` | 代码检索，依赖全文或向量索引 |
| explain、pdg_query | `{"target":"priceOrder"}`、`{"target":"priceOrder","mode":"flows"}` | 污点与程序依赖，需要 --pdg |
| api_impact | `{"route":"/order"}` | 路由影响 |
| route_map、tool_map、shape_check | `{}` | 路由、工具、响应字段一致性 |
| check | `{}` | 循环依赖 |
| detect_changes | `{"base_ref":"<可解析的提交哈希>"}` | 对比快照 HEAD，仅支持 7 至 40 位十六进制基准提交 |
| grep、read_file | `{"pattern":"priceOrder"}`、`{"path":"src/order.ts"}` | 检索与读取快照内的代码。read_file 行范围使用原生的零基下标 |
| rename_preview | `{"symbol_name":"priceOrder","new_name":"computePrice"}` | 只预览语义变更 |

图谱清单沿用 GET /graphs。其他参数参见[工具定义](../../cimigraph/src/mcp/tools.ts)与[HTTP 限制](../../enterprise/src/native-worker.js)。不接受 repo、branch、worktree、组路由、任意 Cypher、写文件或远程刷新。单图原生工具和跨图关系查询的返回结构、关系过滤及证据丰富程度不同，调用时根据用途选择。原生权限可能暴露源码，仅发给可信后端。没有快照返回 409，未授权返回 403，资源忙或快照不可用返回 503，超时返回 504。读取期间发布了新版本，或在取得租约时发现快照正被回收，返回 409，调用方应刷新图谱元数据后重试。读租约只保护本次查询，不支持按历史 revision 读取。
