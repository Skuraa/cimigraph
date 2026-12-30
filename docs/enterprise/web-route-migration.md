# 企业 Web 入口

网关提供统一的 [HTTP API](openapi.yaml)。默认打开知识库控制台，图谱浏览使用 `?view=graph`，影响分析使用 `?view=impact`。客户端通过同源网关读取已发布版本。

## 企业 CLI（W01）

由运行环境注入平台签发的 `CIMIGRAPH_API_TOKEN`；不要把令牌放进命令行或 URL。使用 API 网关的 HTTPS origin；本地开发仅允许 `127.0.0.1` 或 `[::1]` 的 HTTP。CLI 直连网关，不使用环境代理。

```sh
node enterprise/src/cli.js --url https://graphs.example.test --kb shop graphs
node enterprise/src/cli.js --url https://graphs.example.test --kb shop \
  submit orders request-42 https://git.example.test/team/orders.git main
```

符号搜索或影响分析返回后，如需翻页，用 `--offset`、`--limit` 及上一页返回的 `--snapshot` 继续查询，避免拼接不同发布版本的结果。

`--help` 列出查询和任务命令。JSON 结果写入 stdout；参数错误退出 2，HTTP 或传输错误退出 1。索引权限与来源由平台和网关校验；提交只传 `requestId`、`gitUrl`、`branch` 及可选的 `full`，不传刷新原因。此 CLI 不连接数据库或本地仓库注册表。
