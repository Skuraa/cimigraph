# 企业部署运维

从[部署清单](deployment.yaml)和[部署指南](docs/enterprise/deployment.md)开始。升级旧集群前先核对[服务更名、切换与回滚步骤](docs/enterprise/service-naming.md)。Web、API、数据库初始化程序和索引进程共用的运行环境分别构建为四个镜像。

| 现象 | 优先检查 |
|---|---|
| Web 无法访问 API | `cimigraph-web` 的 `CIMIGRAPH_UPSTREAM_URL` 是否指向 `http://cimigraph-api:8080`，API Pod 的 `db-migrate` 是否成功退出 |
| Git 更新后图谱未发布 | `cimigraph-graph-indexer` 的任务租约、来源白名单、Git 凭据和临时目录，以及 PostgreSQL、Neo4j 连接 |
| 图谱已更新，检索索引仍未就绪 | 先看任务的 `graphStatus` 与 `search` 字段，再检查 `cimigraph-search-indexer`、模型和 Elasticsearch。可运行 `search-index-admin check <kb>` 核对活动版本与已发布清单 |
| 已就绪的检索请求超时或降级 | `cimigraph-api` 的在线检索配置、Elasticsearch 查询和查询向量服务 |
| 过期分区持续积压 | `cimigraph-search-index-gc` 的对账、分区引用、宽限期和 Elasticsearch 删除结果 |

[索引任务](docs/enterprise/indexing.md)说明图谱与检索阶段的关系。API 和 MCP 查询返回文件路径和行号，查看源码请在 Git 平台打开对应提交。
