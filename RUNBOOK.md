# 企业部署运维

部署入口为仓库根目录的 [deployment.yaml](deployment.yaml)。Web、API、parser、query、indexer 和 migrate 使用独立镜像。

索引器按提交号和解析配置判断是否需要构图。任务只在 Pod 本地临时目录检出源码，结束后清理。Neo4j 保存图谱，PostgreSQL 保存版本指针、索引元数据、任务和报告。

企业 API 和 MCP 提供符号搜索、邻域、上下文、调用链、影响和报告。查询返回文件路径和行号，查看源码请在 Git 平台打开对应提交。

升级旧环境时先排空旧任务，按[源码卷下线说明](docs/enterprise/ephemeral-checkout-plan.md)处理已有存储。

详见[发布与回滚](docs/enterprise/deployment.md)和[索引任务](docs/enterprise/indexing.md)。
