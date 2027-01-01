# 企业服务架构

Web、知识库平台与 MCP 适配器通过企业 API 使用受权限约束的知识库。每个知识库可以关联多张图，每张图绑定受管 Git 来源与分支。

```mermaid
flowchart LR
  Web["cimigraph-web"] --> API["cimigraph-api"]
  MCP --> API
  Platform["知识库平台"] --> API
  API -->|提交任务与读取版本| PG[(PostgreSQL)]
  API --> Redis
  API -->|图查询| Neo4j
  API -->|在线检索| ES[(Elasticsearch)]
  API -->|查询向量| Model["Embedding 服务"]
  Graph["graph-indexer"] -->|领取图任务与登记检索任务| PG
  Graph -->|检出| Git
  Graph -->|发布图谱| Neo4j
  Search["search-indexer"] -->|领取构建任务与发布清单| PG
  Search -->|读取快照| Neo4j
  Search -->|文档向量| Model
  Search -->|写入词项和向量| ES
  GC["search-index-gc"] -->|对账| PG
  GC -->|回收分区| ES
  Admin["search-index-admin"] -->|开关与回填| PG
  Admin -->|初始化与检查| ES
```

`db-migrate` 作为 API Pod 的初始化容器，完成 PostgreSQL 和图数据库初始化后退出。图谱与检索索引分别发布。`graph-indexer` 在切换图版本的事务内按知识库配置登记检索构建任务。即使本次跳过构图，也会检查是否需要补建。`search-indexer` 校验 Elasticsearch 中的文档和向量后再发布检索清单。API 根据已发布的版本提供查询。

两个索引器与回收进程使用独立的 Deployment。管理命令通过一次性 Job 执行。四者共用 `cimigraph-indexer` 镜像，入口见[服务清单](docs/enterprise/service-naming.md)。详见[索引协议](docs/enterprise/indexing.md)。

## 大图浏览

通过知识库控制台选择图谱，按版本读取图页和邻域。客户端切换版本时取消旧请求，影响分析按层展开。详见[查询指南](docs/enterprise/query.md)。
