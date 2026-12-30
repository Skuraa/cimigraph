# 企业部署运维

根目录的 Compose 启动企业 API、解析服务、查询服务、索引执行池、PostgreSQL 和 Neo4j。镜像分别用 `Dockerfile.enterprise` 和 `Dockerfile.engine` 构建，通过 `CIMIGRAPH_API_IMAGE` 和 `CIMIGRAPH_ENGINE_IMAGE` 注入。索引镜像通过角色配置启动企业进程。

解析器从受管 Git 提交直接生成图记录并发布到 Neo4j。索引器保存源码 checkout 与快照清单，PostgreSQL 保存元数据、版本指针、任务和报告。提交变化时全量重建，未变化时跳过。原有候选版本隔离、PG 事务切换和读租约继续生效。

企业图接口保留符号搜索、邻域、上下文、调用链、影响和报告。源码读取使用 `tools/read_file`。企业 API 和 MCP 工具清单采用统一的远程查询契约。解析管线仍可生成 PDG 图记录。

Helm 和 Kustomize 使用外部 Neo4j，通过 `cimigraph-neo4j` Secret 传入 `url` 和 `password`。

详见[发布与回滚](docs/enterprise/deployment.md)和[索引任务](docs/enterprise/indexing.md)。
