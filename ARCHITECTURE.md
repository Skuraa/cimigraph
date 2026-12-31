# 企业服务架构

Web、知识库平台与 MCP 适配器通过企业 API 使用受权限约束的知识库。每个知识库可以关联多张图，每张图绑定受管 Git 来源与分支。

```mermaid
flowchart LR
  Web --> Backend
  MCP --> Backend
  Backend --> PostgreSQL
  Backend --> Redis
  Backend --> Neo4j
  Indexer --> PostgreSQL
  Indexer --> Git
  Indexer --> Neo4j
```

Worker 获取租约后检出指定提交，分析器在内存中构图并先发布节点再发布关系。Python 后端根据 PostgreSQL 中的版本指针读取已完成的图，读租约保护正在使用的快照。详见[索引协议](docs/enterprise/indexing.md)。

## 大图浏览

通过知识库控制台选择图谱，按版本读取图页和邻域。客户端切换版本时取消旧请求，影响分析按层展开。详见[查询指南](docs/enterprise/query.md)。
