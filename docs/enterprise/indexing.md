# 知识库统一调度代码索引

知识库服务决定何时同步、用户是否有权刷新以及哪个知识库拥有仓库。cimigraph 接收请求、排队、拉取 Git、分析和发布。知识库服务只需要 HTTP 凭据。现有系统可以直接使用 [OpenAPI](openapi.yaml) 或引入 [Node.js 接入模块](../../enterprise/integration/knowledge-base.js)。

```mermaid
flowchart LR
  A[首次绑定] --> KB[知识库服务]
  B[GitHub Push] --> KB
  C[用户刷新] --> KB
  D[定时检查] --> KB
  KB -->|POST index-jobs| API[cimigraph API]
  KB -->|GET 进度| API
  API --> Q[(PostgreSQL 任务与绑定)]
  W[受限 Worker 池] -->|领取和续租| Q
  W -->|拉取分支| G[Git]
  W --> R[(版本化索引卷)]
  W -->|原子发布| P[(同一数据库中的图谱)]
  API -->|查询| P
```

## 生命周期

| 对象 | 绑定和保留策略 |
|---|---|
| 知识库 | 一个 knowledgeBaseId 对应多张图谱 |
| 图谱 | graphId 全局唯一，固定到知识库。每次成功发布生成一个 revision |
| 索引来源 | 一个 graphId 绑定一个受信任的 Git HTTPS URL 和分支，sourceId 标识这次绑定。相同仓库的多个分支用不同 graphId |
| 同步任务 | jobId 对应一次请求，记录状态、阶段、提交号、版本、执行次数与错误。结束后保留 30 天，包含请求去重记录 |
| 执行进程 | 每个 Worker Pod 同时只运行一个任务，任务结束释放分析进程，Worker 继续等待。当前快照一直保留，淘汰或失败的受管快照至少保留 24 小时后清理。回收跳过持有有效读租约的快照；查询工作进程关闭后释放租约，未能释放的租约自取得起 120 秒后失效。固定期限不覆盖长期挂起的工作进程。已认领但中断的清理在下一轮继续。Worker 每小时清理一批，停机和积压会延后清理 |

新流程用受限 Worker 池，任务完全由数据库记录。不要同时为受管图谱运行旧 Job。旧入口和外部 PUT 不可覆盖已绑定图谱。解绑不会删除已发布版本，图谱删除仍然需要 write 权限和 If-Match。

## 一个构建入口

在知识库服务中保存 BASE_URL 和 INDEX_TOKEN。只给该服务开通目标库的 index 权限，浏览器不持有此令牌。每次请求都携带经预先批准的仓库与分支，具体部署见下文。

```sh
KB="$BASE_URL/api/v1/knowledge-bases/kb-demo"
GRAPH="$KB/graphs/orders"
submit_index() {
  curl -fsS -X POST "$GRAPH/index-jobs" -H "Authorization: Bearer $INDEX_TOKEN" \
    -H 'Content-Type: application/json' -d "$1"
}
submit_index '{"requestId":"orders-20261229-001","gitUrl":"https://code.example.org/acme/orders.git","branch":"main"}'
```

返回 HTTP 202、Location 和 jobId。首次请求同时完成来源绑定并入队，后续请求刷新同一来源。cimigraph 不需要也不接收「刷新原因」：知识库平台自行决定何时调用（人工刷新、定时策略或 Git Push 事件处理后都发同样的请求）。任务失败时保留绑定，下一次可直接刷新。需要强制重建时追加 `"full":true`。

- 请求体上限 8 KiB。requestId 在同一个知识库内唯一，使用 1 至 128 个字母、数字、下划线、连字符和非首位点号。建议由业务事件 ID 和图谱 ID 派生。相同参数重试返回之前的任务，复用 ID 但参数不同返回 409。确需重新执行失败任务时使用新的 ID。
- gitUrl 和 branch 每次必传，必须与服务端批准的来源完全一致。已绑定的图谱不接受另一个仓库或分支：平台改换仓库时分配新的 graphId，或先解绑再重新提交。默认 full=false。自动更新跟踪配置分支的最新提交，延迟的推送不会指定旧提交回滚。多个事件各自排队，可能共同指向最新提交，后续检查发现无变化时跳过。
- 仅当旧快照的绑定、目录、提交和索引完整性匹配，且旧提交为新提交祖先时，才复制旧索引并交给原生引擎增量更新。首次发布、分支历史改写、缓存缺失或强制刷新走全量。strategy 反映调度策略，原生引擎仍可能根据变动范围升级为全量写入。SQL 查询索引和数据页仍然整图原子替换。
- HTTP 429 表示排队已满，按照 Retry-After 的秒数退避并重用原请求 ID。实际 Git 拉取失败或分析失败标为 failed，保留上一已发布版本。定时对账可以补齐漏掉的推送。

## 查询与解绑

```sh
curl -fsS -H "Authorization: Bearer $INDEX_TOKEN" "$KB/index-jobs/$JOB_ID"
curl -fsS -H "Authorization: Bearer $INDEX_TOKEN" "$GRAPH/index-jobs?limit=20"
curl -fsS -H "Authorization: Bearer $INDEX_TOKEN" "$KB/index-jobs?limit=50"
curl -fsS -H "Authorization: Bearer $INDEX_TOKEN" "$GRAPH/index-source"
# 取消排队或执行中的任务（执行中的在持有者下一次续租时终止，不发布结果）
curl -fsS -X POST -H "Authorization: Bearer $INDEX_TOKEN" "$KB/index-jobs/$JOB_ID/cancel"
# 以原参数重试失败或已取消的任务，返回 202 和任务地址；同一原任务的重试请求总是返回同一个重试任务（202 可能是重放），重试任务失败或取消后可用其 ID 再次重试
curl -fsS -X POST -H "Authorization: Bearer $INDEX_TOKEN" "$KB/index-jobs/$JOB_ID/retry"
# 进度流：text/event-stream，任意副本可服务重连，终态后自动关闭
curl -fsS -N -H "Authorization: Bearer $INDEX_TOKEN" "$KB/index-jobs/$JOB_ID/events"
```

任务状态可按 2 至 5 秒间隔轮询，收到终态停止。status 为 queued、running、succeeded、skipped、failed 或 cancelled。stage 包含 fetch、analyze、publish，progress 从 0 到 100，按阶段和 CLI 输出估算，不能用于承诺剩余时间。正常结束返回 commit 和 revision。skipped 保留当前 revision。错误示例为 fetch_failed、analyze_failed、publish_failed、timeout 和 lease_expired。已取消的执行中任务在持有者下一次续租时终止，取消请求与发布在同一行上原子互斥，已取消任务不会发布结果。任务响应不返回 Git 日志或凭据。

进度流断开后将最后完整事件的 `id` 原样放入 `Last-Event-ID`。它是不透明的快照游标，不是进度值或可排序序号。服务端只抑制完全相同的非终态快照；重新领取后即使进度降低也会推送，终态总会再次发送后关闭。旧数字 ID 会触发发送当前快照。流同步当前状态，不回放历史进度；旧解析副本不具备新语义，滚动更新时可用状态接口确认终态。

需要改绑时先停止该来源的回调和定时任务，等运行中与排队中的任务结束，从 index-source 获取 sourceId，调用 `DELETE $GRAPH/index-source?sourceId=<当前值>`，成功返回 204。随后用新的 requestId 和新来源重新提交。期间旧图仍可读。

只允许刷新现有绑定的客户端，应将 `GET $GRAPH/index-source` 返回的强 ETag 原样用于索引提交的 `If-Match` 请求头。解析服务在与解绑共用的事务锁下核对当前绑定；变更或解绑后，旧条件返回 412，不创建新任务或绑定。同一已接受请求的幂等重放仍返回原任务。首次提交或平台明确改绑后不带该请求头。先完成所有网关和解析副本升级，再启用依赖该条件的客户端；旧解析副本不保证此语义。

## 知识库侧接入

以下代码运行在知识库服务进程中。挂载 Webhook 时保留原始请求字节，路由放在 JSON 解析中间件之前。以服务端配置选择绑定，禁止通过外部回调直接指定知识库、令牌或 URL。绑定随第一次提交自动完成，再启用定时任务。示例为 Node.js HTTP 处理器，使用 Express 时可直接接到对应 POST 路由。

```js
import { indexingClient, githubWebhook, startSchedule }
  from './enterprise/integration/knowledge-base.js';

const client = indexingClient({
  baseUrl: process.env.CIMIGRAPH_URL,
  token: process.env.INDEX_TOKEN,
  knowledgeBaseId: 'kb-demo',
  graphId: 'orders',
});

// 首次提交即绑定来源，之后同一来源的请求都是刷新
await client.submit('orders-20261229-001', 'https://code.example.org/acme/orders.git', 'main');
app.post('/hooks/orders', githubWebhook(client, process.env.ORDERS_HOOK_SECRET));
const stop = startSchedule(client, 60);
process.once('SIGTERM', stop);

// 用户点击刷新后，校验业务权限，再调用 client.refresh(actionId, false)
// 使用 client.status(jobId) 查询进度
```

GitHub Webhook 选择 push 和 application/json，使用独立随机密钥，至少 32 个字符。接入模块按 [GitHub 的签名校验方式](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) 校验原始请求的 X-Hub-Signature-256，最多接收 5 MiB，过滤仓库、分支和删除事件。相同签名内容重复投递只创建一次任务。其他 Git 平台由知识库服务按对应协议验证后调用 client.push(eventId)。

startSchedule 启动时检查当前 UTC 时间段，每 15 秒检查是否进入新的时间段。重复的知识库服务副本提交相同的时间段 ID，在服务端去重。已有调度平台可直接调用 client.scheduled(slotId)，无需另启定时器。该适配器需要安装到现有知识库服务，cimigraph 不会自行注册外部 Webhook 或启动知识库定时器。

## 全局并发与资源

使用独立的 indexAdmin 令牌访问内网管理接口。以下示例限制全局最多 2 个执行中、100 个等待中的请求。

```sh
curl -fsS -X PUT "$BASE_URL/api/v1/index-limits" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"maxRunning":2,"maxQueued":100,"maxPerKb":1}'
curl -fsS -H "Authorization: Bearer $ADMIN_TOKEN" "$BASE_URL/api/v1/index-limits"
```

返回 maxRunning、maxQueued、maxPerKb、running、queued。参数范围依次为 1 至 256、1 至 100000 和 1 至 256；三个字段必须同时提供。maxPerKb 限制单个知识库同时运行的构建任务数，防止一个租户占满执行池。调低上限时已运行任务正常收尾，多余的排队任务继续保留。提高并发不会自动增加 Worker 数量。

- 所有副本在同一个 PostgreSQL 库中锁定限额行后领取任务。按创建时间选择可运行的任务，每个图谱最多一个运行任务。实际正常并发不超过 Worker 数和全局限额中的较小者。选择只运行一个 Worker 时，同时将 Deployment 副本数和 maxRunning 设为 1。
- [Worker 清单](../../deploy/index-workers.yaml) 默认 2 副本，每个进程单任务，单 Pod 请求 1 CPU、2 GiB，限制 2 CPU、4 GiB。两个稳定运行的 Pod 合计上限为 4 CPU、8 GiB，另需计入 API、数据库、临时卷及快照存储。滚动更新配置 maxSurge=0。集群存在硬资源预算时，再使用独立命名空间的 ResourceQuota 或相应平台配额约束终止中的 Pod 和其他工作负载。
- Worker 每 15 秒续租，租约 90 秒。异常退出后由其他 Worker 检查过期任务，最多尝试 3 次。单次执行最长 1 小时。图谱写入和成功状态在同一事务中提交，过期执行进程失去发布权。租约负责控制发布权，物理资源上限由容器和集群配额保障。非受管旧 Job 不计入队列。

## 本地启动与 K8s 发布

首次使用前先迁移数据库，给运行角色授予新增表权限。参照[部署手册](deployment.md)的前 3 节准备镜像、PostgreSQL、Secret 和 API。将本节的来源和令牌配置补充到相应 Secret。普通查询仍可独立运行，不启用同步时不需要额外的来源配置。

**来源策略**。API 与 Worker 都设置 CIMIGRAPH_INDEX_SOURCES，精确匹配知识库、URL 和分支。只允许已审查的仓库与分支，拒绝客户端传入本地路径、嵌入凭据、重定向、子模块、符号链接和仓库自带的根 .cimigraph 索引。示例为单条规则，多仓库时追加数组元素。不要允许不受信任的代码在共享部署中运行。

```json
[{"knowledgeBaseId":"kb-demo","gitUrl":"https://code.example.org/acme/orders.git","branch":"main"}]
```

**令牌示意**。以两个独立的高熵值替换占位符。indexAdmin 只用于全局限额，建议将其知识库列表留空。普通 write 权限不能提交任务。

```json
[
  {"token":"<索引服务随机令牌>","knowledgeBases":["kb-demo"],"write":false,"index":true},
  {"token":"<独立的全局管理令牌>","knowledgeBases":[],"write":false,"indexAdmin":true}
]
```

**本机**。在项目根目录完成 README 的依赖和 CLI 构建。用本机只读凭据文件配置环境变量，API 和 Worker 应使用同一个 SQLITE 文件。SQLite 适合本地试用，发布期间存在单写者限制。

```sh
export CIMIGRAPH_DRIVER=sqlite
export CIMIGRAPH_SQLITE="$HOME/cimigraph-worker.sqlite"
export CIMIGRAPH_INDEX_ROOT="$HOME/.cimigraph-snapshots"
mkdir -p "$CIMIGRAPH_INDEX_ROOT"
export CIMIGRAPH_INDEX_SOURCES="$(cat "$SECRET_DIR/sources")"
export CIMIGRAPH_TOKENS="$(cat "$SECRET_DIR/tokens")"
npm run migrate --prefix enterprise
node enterprise/src/server.js &
API_PID=$!
unset CIMIGRAPH_TOKENS
node enterprise/src/index-worker.js
```

另开终端按前文调用接口。测试结束后停止 Worker，再在启动终端运行 `kill "$API_PID"`。仅在需要原生分析时，给 API 配置 `CIMIGRAPH_SNAPSHOT_ROOT` 为同一目录并为可信后端配置 engine 权限。

**Kubernetes**。准备 UID 1000 可读写的 RWX 卷 cimigraph-snapshots，预留每个仓库 Git 历史、原生索引、24 小时内的替换快照以及并发构建空间。所有 Worker 使用相同的挂载路径。启用原生只读接口时，用 deploy/k8s-native 渲染 API，它以只读方式挂载此卷。Worker 直接拉取 Git，无需旧 Job 的 cimigraph-source PVC，无需为知识库授予 Kubernetes API 权限。

```sh
kubectl -n cimigraph create secret generic cimigraph-index-sources \
  --from-file=sources="$SECRET_DIR/sources" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n cimigraph create secret generic cimigraph-auth \
  --from-file=tokens="$SECRET_DIR/tokens" --dry-run=client -o yaml | kubectl apply -f -
kubectl -n cimigraph get pvc cimigraph-snapshots
sed "s|registry.example.com/cimigraph/cli:1.0.0|$REGISTRY/cli:$TAG|g" \
  deploy/index-workers.yaml > "$RELEASE_DIR/workers.yaml"
kubectl -n cimigraph apply --dry-run=server -f "$RELEASE_DIR/workers.yaml"
kubectl -n cimigraph apply -f "$RELEASE_DIR/workers.yaml"
kubectl -n cimigraph rollout status deployment/cimigraph-indexer
```

变更配置后重启 API 和 Worker 以加载新环境变量，tokens 文件须保留仍在使用的其他令牌。私有 Git 使用只读凭据和平台提供的 GIT_ASKPASS，可选 Secret cimigraph-index-git 的 askpass 文件按可执行文件挂载到 /run/git/askpass。按批准的主机和仓库控制凭据范围。需要内部 CA 时将证书挂载到 Worker 并配置 GIT_SSL_CAINFO。离线环境可由管理员在 Worker 设置 CIMIGRAPH_INDEX_MIRRORS，将批准的 URL 映射到只读本地镜像的绝对路径。该路径不接受 HTTP 传参。

只将 index-jobs、index-source 和 index-limits 开放给相应的内网服务。配置网关时注意普通查询和管理路径的访问边界。定时任务与 Webhook 在知识库侧接入后再开启流量。直接写库的一次性 Kubernetes Job 入口已退役，勿与受管队列混用。

**切换到结构 v6**：迁移只新增快照读租约和回收认领两张表，可先迁移并授予运行角色读写权限。旧版查询不申请租约，旧版 Worker 会忽略租约，二者任一仍在线都不能保证快照读保护。切换时暂停原生查询和索引提交，排空正在执行的读取和索引任务，停止全部旧 Worker 与独立写入入口。全部原生查询副本切到新版并就绪后，启动新版 Worker，再恢复查询和提交。回滚同样先暂停流量并排空，先停新版写入者，再启动旧版；无需删除 v6 表，但回滚后不承诺租约保护。
