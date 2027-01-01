# 服务更名明细与升级指南

本次调整以 `051f1269` 为基线。看到服务名称就能判断请求由谁处理、数据由谁构建。**线上代码检索由 `cimigraph-api` 提供。`cimigraph-search-indexer` 在后台构建检索索引。** 它既写入关键词，也写入向量，还会复用已有分区、校验写入结果并发布索引清单。因此名称保留 `search` 表示索引用途，用 `indexer` 表示构建职责。

[架构与数据流](../../ARCHITECTURE.md) · [部署清单](../../deployment.yaml) · [构建与部署](deployment.md) · [验证步骤](../../TESTING.md)

## 运行角色

| 原名称 | 现名称 | 资源类型与改名原因 |
|---|---|---|
| `cimigraph-web` | `cimigraph-web` | Web Deployment 与 Service。前端职责清晰，保留名称 |
| `cimigraph-backend` | `cimigraph-api` | Python Deployment 与 Service。统一承接 HTTP 请求、鉴权、任务调度、报告、图谱查询和在线检索 |
| `cimigraph-indexer` | `cimigraph-graph-indexer` | Deployment。限定为受管 Git 检出、分析和图谱发布，与检索索引构建区分 |
| `cimigraph-search-runner` | `cimigraph-search-indexer` | Deployment。领取检索构建任务，读取图谱快照，生成词项和向量，写入并验证 Elasticsearch |
| `cimigraph-search-gc` | `cimigraph-search-index-gc` | Deployment。对账、清理过期记录和回收无引用的检索索引分区 |
| `cimigraph-search-admin-init` | `cimigraph-search-index-admin-init` | 可选 Job 示例。`init` 是本例操作，管理程序还支持按知识库启停、检查与回填 |
| `migrate` 容器与 `cimigraph-migrate` 镜像 | `db-migrate` 容器与 `cimigraph-db-migrate` 镜像 | API 的初始化容器，说明迁移目标是数据库，执行成功后退出 |

只有 API 和 Web 向调用方提供应用层 Kubernetes Service。两个索引器和回收进程直接使用 PostgreSQL，不需要 HTTP Service。应用镜像仍为四个。

| 构建目录 | 镜像 | 调整原因 |
|---|---|---|
| [services/web](../../services/web) | `cimigraph-web` | 保留现有目录和镜像，Web 跟随新 API 服务地址 |
| [services/api](../../services/api) | `cimigraph-api` | 整体迁移 `services/backend`，保持目录、镜像和运行角色同名 |
| [services/db-migrate](../../services/db-migrate) | `cimigraph-db-migrate` | 整体迁移 `services/migrate`，保留 `migrate.py`、SQL 和 Cypher 文件内容 |
| [services/indexer](../../services/indexer) | `cimigraph-indexer` | 保留共享镜像、npm 包名和构建目录。镜像包含四个入口，图谱索引器的 Deployment 单独更名 |

## 代码与启动命令

下表中的文件位于 [services/indexer/enterprise/src](../../services/indexer/enterprise/src)。同步更新静态导入、导出、子进程 `fork` 路径、帮助文本、进程错误日志与测试引用。队列和版本表沿用现有 SQL。

| 原文件 | 现文件 | 职责与原因 |
|---|---|---|
| `index-worker.js` | `graph-indexer.js` | 常驻父进程，领取图任务、续租并监督子进程 |
| `index-attempt.js` | `graph-index-attempt.js` | 单次图谱构建尝试，在临时工作区检出、解析和发布，按配置登记检索任务 |
| `index-queue.js` | `graph-index-queue.js` | 图任务队列及其来源校验，区分两类任务 |
| `versions.js` | `graph-versions.js` | 更新图谱存储版本的有效期，回收过期图版本 |
| `search-runner.js` | `search-indexer.js` | 常驻父进程，负责领取、续租和监督检索索引构建 |
| `search-attempt.js` | `search-index-attempt.js` | 子进程只执行父进程发来的单次尝试，避免重复领取 |
| `search-worker.js` | `search-index-builder.js` | 构建实现，执行分块、分词、向量复用与推理、批量写入、校验和发布 |
| `search-queue.js` | `search-index-queue.js` | 检索索引任务队列的导出入口 |
| `index-versions.js` | `search-index-versions.js` | 管理检索构建任务、可见版本、清单、分区与构建保护 |
| `search-gc.js` | `search-index-gc.js` | 独立对账与回收，明确清理对象 |
| `search-admin.js` | `search-index-admin.js` | 一次性管理命令，明确管理对象 |

内部函数名称与文件职责保持一致。

| 原标识符 | 新标识符 |
|---|---|
| `indexQueue` / `searchQueue` | `graphIndexQueue` / `searchIndexQueue` |
| `touchVersion` / `retireVersion` / `collectVersions` | `touchGraphVersion` / `retireGraphVersion` / `collectGraphVersions` |
| `ensureSearchJob` / `lockSearchJob` | `ensureSearchIndexJob` / `lockSearchIndexJob` |
| `superviseSearchJob` / `executeSearchJob` | `superviseSearchIndexJob` / `executeSearchIndexJob` |
| `runSearchOnce` | `runSearchIndexOnce` |

[package.json](../../services/indexer/enterprise/package.json) 的脚本从 `services/indexer/enterprise` 运行。生产镜像直接执行下表的 Node 命令。旧文件名和旧 npm 脚本未保留别名，外部发布脚本需同步更新。

| 原 npm 脚本 | 现 npm 脚本 | 镜像内命令 |
|---|---|---|
| `start` | `start` 或 `graph-indexer` | `node src/graph-indexer.js` |
| `search-runner` | `search-indexer` | `node src/search-indexer.js` |
| `search-gc` | `search-index-gc` | `node src/search-index-gc.js` |
| `search-admin` | `search-index-admin` | `node src/search-index-admin.js <操作>` |

前三个入口都可加 `--once` 执行一轮。管理操作保留 `init`、`enable <kb> --profile <id>`、`disable <kb>`、`check <kb>` 和 `backfill <kb> [--batch-size <n>]`。图谱任务临时目录前缀改为 `cimigraph-graph-index-`，便于排查磁盘占用。

## 部署、工具和文档

- [deployment.yaml](../../deployment.yaml) 同步修改资源名、Pod 标签、选择器、API 拓扑分布标签、容器名、镜像与启动命令。容器 `backend`、`worker`、`runner`、`gc`、`admin` 依次改为 `api`、`graph-indexer`、`search-indexer`、`search-index-gc`、`search-index-admin`。管理 Job 保持注释状态，避免普通部署触发初始化。
- Web 的 `CIMIGRAPH_UPSTREAM_URL` 从 `http://cimigraph-backend:8080` 改为 `http://cimigraph-api:8080`，同步更新 `start.sh` 的配置提示与 `runtime-config.js` 的说明。浏览器仍通过同源 `/api/` 调用。
- 图谱索引器移除无用的 ES 地址、索引名和模型配置示例。检索索引器显式配置 `CIMIGRAPH_NEO4J_DATABASE`，与图谱写入端一致。API、检索索引器、回收进程和管理 Job 共用同一 ES 目标。模型服务需另行提供，启用语义查询时在 API 中配置相同模型。
- [索引镜像](../../services/indexer/Dockerfile) 默认运行 `graph-indexer.js`，删除未使用的 `PORT=8080` 与 `EXPOSE 8080` 声明。实际 API 监听端口仍为 8080。
- [CI](../../.github/workflows/graph-contracts.yml) 更新 Python 依赖和测试路径，并在索引引擎编译后运行企业索引器测试。`.prettierrc` 中失效的 `cimigraph-web/src/index.css` 路径改为 `services/web/src/index.css`，恢复部署测试文件的格式检查。
- [README](../../README.md)、架构图、[运维手册](../../RUNBOOK.md)、测试指南与企业版部署、交付、临时检出、索引、检索设计及修复计划、报告、MCP 和验证文档统一当前入口。报告指南中的构建命令和语义包、契约清单链接改用 `services/indexer/cimigraph` 下的实际路径。历史验收记录保留当时环境，设计稿中的拟议接口不作为现行契约。

## 兼容性与切换

数据库表名、列名（包括 `cimigraph_versions.backend`）、数据格式、OpenAPI、HTTP 路由、请求响应、错误码及错误文案、SSE、MCP 工具、Secret 名称和业务环境变量名均保留。图谱与检索任务的租约、重试、发布和回收逻辑没有变化。相同模型和索引配置下，仅更名无需迁移数据或重建索引。

**已有集群需分步切换。** 资源改名会创建新对象，直接应用整份新清单会留下旧对象。`Recreate` 只对同一个 Deployment 的更新生效。

1. 保存旧清单、镜像标签和副本数。按[部署指南](deployment.md)构建并推送新镜像，使用新标签或摘要，特别注意共享索引镜像。同步调整集群内直连地址、网关、网络策略、弹性伸缩、监控、告警和外部 Job 脚本。
2. 先单独发布 `cimigraph-api` Service 和 Deployment，确认 `db-migrate` 完成、API 就绪。切换 Web 和其他调用方到新地址。通过 Web 验证鉴权、图谱读取和检索请求后，再下线旧 API。保持原有数据库、Secret 与 PVC。
3. 暂停新的索引提交及回填，等待在途任务收尾。将旧 `cimigraph-indexer`、`cimigraph-search-runner`、`cimigraph-search-gc` Deployment 缩至零，确认旧 Pod 完全退出，再启动对应的新 Deployment。只切换原本启用的角色。
4. 提交一个受管测试仓库，核对 `graphStatus`、`search.status`、整体 `status` 和对应版本的查询结果。确认回收进程和管理命令可用，恢复提交。验证完成后清理旧 Deployment 和旧 API Service，保留数据库与存储卷。
5. 回滚时先暂停提交并停止新索引进程，恢复旧镜像、旧命令和旧副本。旧 API 就绪后将 Web 和直连调用方切回旧地址，再撤下新资源。避免新旧进程交叉消费任务。

## 测试改动与验证结果

- [索引器测试](../../services/indexer/enterprise/test)将 `search-runner.test.js`、`search-worker.test.js`、`search-admin.test.js`、`search-gc.test.js`、`search-lifecycle.test.js` 依次改为 `search-indexer.test.js`、`search-index-builder.test.js`、`search-index-admin.test.js`、`search-index-gc.test.js`、`search-index-lifecycle.test.js`。更新 `embedding-config.test.js`、构建测试辅助函数和 SQL 路径。新增真实启动 `search-indexer --once` 并派生子进程的测试，通过本机 HTTP 模拟模型服务与 Elasticsearch，检查任务成功、图谱归属、词项和向量。
- [API 测试](../../services/api/tests)将 `backend_env`、`backend`、`index_backend` 夹具改为 `api_env`、`api`、`index_api`。构图契约测试使用新目录及 `graph-indexer.js`，MCP 测试提示更新为新的 pytest 路径。
- [部署测试](../../tests/deployment/kubernetes.js)补齐原来遗漏的 Elasticsearch 数据卷和新增工作负载，校验 9 个 Deployment、3 个 PVC、8 种镜像、API 代理目标、四个 Node 入口、选择器和示例 Job。

| 本地验证 | 结果 |
|---|---|
| 企业索引器 | 76 项通过，包含实际父子进程与本机模拟 HTTP 服务 |
| API、迁移、真实 Git 构图与 MCP | 在独立 PostgreSQL 16 空库中通过 32 项 |
| Web | 生产构建成功，53 项测试通过 |
| Kubernetes 清单 | 3 项通过，包含注释中的可选 Job |
| 接口与数据兼容性 | 对比 9 个 Python API 模块的可执行语法树，逐字节比对迁移文件、OpenAPI、HTTP 示例、MCP 和 Web 客户端，均与基线一致 |
| Node 入口 | 两个索引器和回收进程分别执行 `--once`，管理命令执行 `check`，均正常退出 |

本地未构建 Docker 镜像，未在真实集群、Neo4j、Elasticsearch 或外部模型服务上执行验收。上述切换与回滚步骤供发布时使用。
