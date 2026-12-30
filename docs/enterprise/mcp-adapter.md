# MCP 外置适配器与能力映射（M01–M03）

[适配器](../../mcp-adapter) 是可选的独立进程：把公开 HTTP API 翻译成 MCP 工具与资源。它不持有引擎、数据库凭据、快照挂载或本机注册表——HTTP API 答不了的能力，适配器也没有。核心服务（`enterprise/`）的依赖仅有 `pg` 与 `redis`，不安装 MCP SDK 也能构建运行。

```sh
CIMIGRAPH_API_URL=http://cimigraph.cimigraph.svc:8080 \
CIMIGRAPH_API_TOKEN=<只读或 engine 令牌> \
CIMIGRAPH_KB=kb-demo \
node mcp-adapter/src/index.js     # stdio MCP 服务器
```

自测：`npm test --prefix mcp-adapter`（含 stdio 端到端：SDK Client → 适配器 → 企业 HTTP API 往返）。

## 能力映射（M03 对照表）

图例：✅ 等价　◐ 部分等价（差异注明）　✗ 缺口（清单已列为待补能力）

### MCP 工具（基线 20 个，`cimigraph/src/mcp/tools.ts`）

| 旧入口 | 目标 HTTP 操作 | 权限 | 状态 |
|---|---|---|---|
| `list_repos` | `GET .../graphs`（适配器 `list_graphs`） | read | ✅ |
| `query` | `POST .../symbols/search`（`symbols_search`）＋ `tools/query`（`native_query`） | read / engine | ◐ 投影侧无全文/向量语义，语义检索需 engine+快照 |
| `impact`、`context`、`trace` | `POST .../impact\|context\|trace` ＋ `tools/*`（`native_*`） | read / engine | ✅ 两条路径并存：投影快、原生证据全 |
| `detect_changes` | `tools/detect_changes`（`native_detect_changes`，需 `base_ref`） | engine | ◐ 仅对比已发布快照，客户端工作区差异未建（清单缺口） |
| `check`、`explain`、`pdg_query`、`api_impact`、`route_map`、`tool_map`、`shape_check` | `tools/{operation}`（`native_*`） | engine | ✅ |
| `read_file`、`grep` | `tools/read_file\|grep`（`native_*`） | engine | ✅ 读的是快照，非本机工作区 |
| `rename` | `tools/rename_preview`（`native_rename_preview`） | engine | ◐ 仅预览；可校验编辑计划与确认流程未建（清单缺口） |
| `refresh_index` | `POST .../index-jobs` | index | ◐ 构建统一走 index-jobs；刷新预检/前后状态未建（清单缺口） |
| `cypher` | — | — | ✗ 单图只读 Cypher 未开放（清单重点缺口） |
| `group_list`、`group_sync` | — | — | ✗ 组/成员/契约状态接口未建（清单缺口） |

异步大图分析另有 `impact_report_create/read/cancel`（映射 `POST/GET/DELETE .../impact-jobs`，read 权限）。

### 入参声明与副作用标注

- `impact/context/callers/callees/trace` 必填 `graphId`。报告创建走知识库级路由，`graphId` 可选。按名称或 UID 定位符号时，可同时提供 `target` 与一种 UID 拼写，但 `targetUid` 和 `target_uid` 不可同时提供。投影 `trace` 与单快照 `native_trace` 均要求起点和终点。
- `native_*` 工具按引擎契约声明必填业务参数（如 `query.search_query`、`impact.direction`、`grep.pattern`、`read_file.path`、`detect_changes.base_ref`、`rename_preview.new_name`、`pdg_query.target+mode`），其余可选参数透传、由服务端复验；`repo`/`worktree`/`dry_run` 等选择器始终被服务端拒绝。
- MCP 注解如实反映副作用：全部查询与 `native_*` 为 `readOnlyHint: true`；`impact_report_create` 为非只读、非破坏、非幂等；`impact_report_cancel` 为非只读、破坏性、幂等（终态任务的 DELETE 是只读空操作）。
- 自测含用 SDK 同款 Ajv 编译全部已发布 schema 的用例：无参工具保持可调用（不出现匹配任何输入的空 `anyOf`），缺业务参数、单端 trace、重复别名在客户端侧即被拒绝，而非事后 400。

### 旧 Web 入口（基线 26 条，`cimigraph/src/server/api.ts`）

| 旧入口 | 目标 | 状态 |
|---|---|---|
| `/api/health`、`/api/heartbeat` | `/livez`、`/readyz` | ✅ |
| `/api/repos`、`/api/repo` | `GET .../graphs`、`GET .../graphs/{id}` | ✅ |
| `/api/graph`、分页 | `GET .../graphs/{id}/pages/{n}?revision=` | ✅ 版本化分页替代全量拉取 |
| `/api/query`、`/api/search` | `symbols/search` / `tools/query` | ◐ 全文与语义检索需 engine 路径 |
| `/api/file`、`/api/grep` | `tools/read_file`、`tools/grep` | ✅ 范围变为已发布快照 |
| `/api/analyze`、`/api/analyze/upload` | `POST .../index-jobs` | ◐ 源码包上传未建（清单缺口：Web 上传） |
| `/api/analyze/:id`、`/api/embed/:id`（进度 SSE） | `GET .../index-jobs/{id}/events` | ◐ 向量化任务未建 |
| `DELETE /api/repo` | `DELETE .../graphs/{id}`（If-Match） | ✅ |
| `/api/processes`、`/api/process`、`/api/clusters`、`/api/cluster`、`/api/ops` | — | ✗ 社区/流程/运维快照未对企业 API 开放（清单缺口） |

### 原生操作（基线 15 个，`enterprise/src/native.js`）

全部经 `tools/{operation}` 等价暴露（适配器 `native_*`，engine 权限）。✅

### MCP 资源与模板（基线 10 个，`cimigraph/src/mcp/resources.ts`）

| 旧资源 | 目标 | 状态 |
|---|---|---|
| `cimigraph://repos` | `cimigraph://kb/{kbId}/graphs` | ✅ |
| `cimigraph://repo/{name}/context` | `cimigraph://kb/{kbId}/graphs/{id}`（元数据） | ◐ 概览字段少于本地 context |
| `repo/{name}/clusters\|processes\|schema`、`group/*`、`setup` | — | ✗ 同上缺口 |

## 退役规则

缺口能力（cypher、group、社区/流程、上传、向量化、rename 确认流）在 HTTP 合同补齐并验证等价前，**不退役任何旧入口**；本地 CLI/MCP 服务器继续独立可用。已标记 ✅ 的入口在核心场景（V01–V08）验收通过后可按 W01–W03 迁移调用方。
