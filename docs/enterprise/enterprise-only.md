# 企业版交付

[部署清单](../../deployment.yaml)使用四个应用镜像。`cimigraph-web` 提供控制台，`cimigraph-api` 提供统一 HTTP 接口，`cimigraph-db-migrate` 在 API 启动前初始化数据库。`cimigraph-indexer` 按启动命令运行图谱索引器、检索索引器、检索索引回收进程或管理 Job。构建命令和配置见[部署指南](deployment.md)。

`graph-indexer` 从受管 Git 提交生成图谱并发布到 Neo4j，随后清理临时目录。PostgreSQL 保存元数据、版本指针、任务和报告。启用混合检索后，`search-indexer` 读取图谱快照，生成关键词和向量索引并写入 Elasticsearch。`search-index-gc` 负责对账与回收，`search-index-admin` 提供初始化、启停、检查和回填命令。

API 和 MCP 提供符号搜索、代码检索、邻域、上下文、调用链、影响和报告。详见[架构图](../../ARCHITECTURE.md)和[服务更名记录](service-naming.md)。
