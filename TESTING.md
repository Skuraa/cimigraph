# 服务验证

使用 Node.js 24、Python 3.13 和 PostgreSQL。索引引擎的原生依赖需要 C++ 工具链。

```sh
npm ci --prefix services/indexer/cimigraph-shared
npm ci --prefix services/indexer/cimigraph
npm ci --prefix services/indexer/enterprise
npm ci --prefix services/web
npm run build --prefix services/web
npm test --prefix services/web
python -m pip install -r services/backend/requirements.txt pytest
python -m pytest services/backend/tests
npm ci --prefix contract-tests
npm run test:k8s --prefix contract-tests
```

设置 TEST_DATABASE_URL 指向专用空 PostgreSQL 数据库。集成测试会重复初始化表结构，创建本地 Git 仓库并运行一次真实索引任务，最后通过后端查询符号。每次测试使用新的空库。

contract-tests/src 保存旧接口的测试参考实现，仅供历史契约和 MCP 适配器测试使用。生产镜像全部从 services 下各自的目录构建。
