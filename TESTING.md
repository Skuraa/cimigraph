# 服务验证

使用 Node.js 24、Python 3.13 和 PostgreSQL。索引引擎的原生依赖需要 C++ 工具链。

```sh
npm ci --prefix services/indexer/cimigraph-shared
npm ci --prefix services/indexer/cimigraph
npm ci --prefix services/indexer/enterprise
npm ci --prefix services/web
npm run build --prefix services/web
npm test --prefix services/web
npm ci --prefix mcp-adapter
python -m pip install -r services/backend/requirements.txt pytest
npm ci --prefix tests/deployment
npm test --prefix tests/deployment
```

设置 TEST_DATABASE_URL 指向专用空 PostgreSQL 数据库。集成测试会重复初始化表结构，创建本地 Git 仓库并运行一次真实索引任务，最后通过后端查询符号。每次测试使用新的空库。

```sh
python -m pytest services/backend/tests
```

测试直接调用 Python 后端，检查权限、图谱发布和版本冲突。MCP 测试通过本地随机端口连接同一个 Python 应用，使用只读令牌验证 HTTP 和 stdio 请求。
