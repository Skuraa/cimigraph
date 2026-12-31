# MCP 外置适配器与能力映射（M01–M03）

[适配器](../../mcp-adapter) 是可选的独立进程：把公开 HTTP API 翻译成 MCP 工具与资源。它不持有引擎、数据库凭据、快照挂载或本机注册表——HTTP API 答不了的能力，适配器也没有。核心服务（`enterprise/`）的依赖仅有 `pg` 与 `redis`，不安装 MCP SDK 也能构建运行。

```sh
CIMIGRAPH_API_URL=http://cimigraph.cimigraph.svc:8080 \
CIMIGRAPH_API_TOKEN=<只读或 engine 令牌> \
CIMIGRAPH_KB=kb-demo \
node mcp-adapter/src/index.js     # stdio MCP 服务器
```

按[测试指南](../../TESTING.md)准备空数据库和依赖，运行 `python -m pytest services/backend/tests/test_api.py -k mcp_adapter`，通过 SDK Client、stdio 和真实 Python HTTP 服务验证工具调用。

## 能力映射（M03 对照表）

图例：✅ 等价　◐ 部分等价（差异注明）　✗ 缺口（清单已列为待补能力）

工具、资源与权限范围由 [MCP 适配器](../../mcp-adapter/src/index.js) 和[企业接口](openapi.yaml)定义。
