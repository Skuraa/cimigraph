# 企业服务验证

在仓库根目录使用 Node.js 24 执行以下命令。构建索引 Worker 需要 C++ 工具链和 Python。

```sh
npm ci --ignore-scripts
npm ci --prefix cimigraph
npm ci --prefix enterprise
npm test --prefix cimigraph
npm test --prefix enterprise
npm ci --prefix cimigraph-web
npm test --prefix cimigraph-web
npm run build --prefix cimigraph-web
npm ci --prefix mcp-adapter
npm test --prefix mcp-adapter
node --test docker-server.test.mjs
node --test enterprise/test/impact-browser.js
```

集成测试使用隔离的 PostgreSQL 与 Neo4j。运行 `npm run test:e2e --prefix enterprise` 后核对跳过项。参考[交付说明](docs/enterprise/enterprise-only.md)。

容器回归使用 `API_IMAGE=<企业 API 镜像> ENGINE_IMAGE=<索引服务镜像> sh enterprise/test/containers.sh`。设置 `TEST_DATABASE_URL` 指向专用空库后可运行 `npm run test:replicas --prefix enterprise`。
