# 旧 Web 路由收敛与迁移（A01）

单一对外合同是 [openapi.yaml](openapi.yaml)（1.4.0）。企业面（知识库、图谱、查询、影响分析、索引任务）只经公共 API 网关（`CIMIGRAPH_ROLE=api`）；解析服务持有索引进度，查询服务持有异步报告。本地 CLI 服务器（`cimigraph serve`）的 `/api/*` 路由在兼容期内继续服务**本机单仓工作流**，不对外暴露。下表是每一处旧路由的归宿；「退役条件」满足前不删除任何旧入口。

## 迁移表

| 本地路由 | 方法 | 统一 API 替代 | 状态 | 退役条件 |
|---|---|---|---|---|
| `/api/health`、`/api/heartbeat` | GET | `GET /livez`、`GET /readyz`（探针）；断连检测由平台网关承担 | 兼容期 | 本地 UI 改用 `/livez` 后 |
| `/api/info` | GET | 无（版本信息归平台发布流程） | 兼容期 | 本地 UI 移除更新横幅依赖 |
| `/api/repos`、`/api/repo` | GET/DELETE | `GET /api/v1/knowledge-bases/{kb}/graphs`（列表/详情）；删除 → `DELETE .../graphs/{id}`（If-Match，解析服务） | 兼容期 | 多仓注册表 UI 迁至知识库选择器（W02 完成） |
| `/api/graph`（NDJSON 全图） | GET | `GET .../graphs/{id}/pages/{n}?revision=` 逐页组装（`loadPublishedGraph`） | 已有替代 | 轻量图入口迁移后 |
| `/api/query`（参数化邻域） | POST | `POST .../neighbors`（一跳）与 `.../context` | 已有替代 | GraphExplorer 本地面板迁移后 |
| `/api/search` | POST | `POST .../symbols/search` | 已有替代 | 同上 |
| `/api/file`、`/api/grep` | GET | 原生只读 `tools/read_file`、`tools/grep`（engine 令牌 + 快照） | 部分替代 | 源码正文投影进入页面或专用只读端点后全量替代 |
| `/api/processes`、`/api/process` | GET | 无（流程投影未入企业投影存储） | 兼容期 | Q01/Q02 补流程投影后 |
| `/api/clusters`、`/api/cluster` | GET | 无（社区聚合未入企业投影存储）；大图首屏先用 `summary` | 兼容期 | 同上 |
| `/api/analyze`、`/api/analyze/upload` | POST | 受管索引：`POST .../graphs/{id}/index-jobs`（requestId/gitUrl/branch）；源码包上传（P01 缺口）未迁移 | 企业面已替代 | 本地上传工作流给出企业等价物后 |
| `/api/analyze/:jobId` | GET/DELETE | `GET .../index-jobs/{id}`、`POST .../cancel`、SSE `.../events` | 已有替代 | 本地 UI 采用统一任务流后 |
| `/api/embed`、`/api/embed/:jobId` | POST/GET/DELETE | 无（向量化归索引 Worker 的资源预算，不由 API 触发） | 兼容期 | P01 向量化任务化后 |
| `/api/ops`、`/api/ops/stream` | GET | 无（运维快照属单机运维面） | 保留本地 | 不对外收敛 |

## 客户端现状

- `cimigraph-web/src/services/knowledge-base-client.ts` 是 Web 的统一企业面客户端：图谱分页/组装/导出、符号搜索、impact/context/callers/callees/trace、summary/neighbors、异步报告、索引任务（提交/取消/重试/SSE）。`KnowledgeImpact`、`KnowledgeGraphExplorer`、`KnowledgeBaseConsole` 三个页面全部经由它工作。
- `backend-client.ts` 及本地探索视图在兼容期内继续走 `/api/*`；其企业等价能力全部验证前不退役旧入口（见上表退役条件）。

## 企业 CLI（W01）

由运行环境注入平台签发的 `CIMIGRAPH_API_TOKEN`；不要把令牌放进命令行或 URL。使用 API 网关的 HTTPS origin；本地开发仅允许 `127.0.0.1` 或 `[::1]` 的 HTTP。CLI 直连网关，不使用环境代理。

```sh
node enterprise/src/cli.js --url https://graphs.example.test --kb shop graphs
node enterprise/src/cli.js --url https://graphs.example.test --kb shop \
  submit orders request-42 https://git.example.test/team/orders.git main
```

符号搜索或影响分析返回后，如需翻页，用 `--offset`、`--limit` 及上一页返回的 `--snapshot` 继续查询，避免拼接不同发布版本的结果。

`--help` 列出查询和任务命令。JSON 结果写入 stdout；参数错误退出 2，HTTP 或传输错误退出 1。索引权限与来源由平台和网关校验；提交只传 `requestId`、`gitUrl`、`branch` 及可选的 `full`，不传刷新原因。此 CLI 不连接数据库或本地仓库注册表。旧 `npm run index` 是直接写入的离线导入命令，不是此接口的别名，也不得与受管 Worker 同时写入同一图谱。

## 归属

- 索引进度、提交、取消、重试：解析服务（网关按操作分类转发）。
- 图谱读取、查询、异步影响报告：查询服务。
- 公共 API 网关不实现业务，仅认证、限额、路由、错误映射与追踪。
