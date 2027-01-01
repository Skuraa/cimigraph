# 大图影响分析和发布

## 如何回答“修改这个方法，涉及到哪些代码”

先用 [符号搜索](query.md) 选定方法的图谱、UID 和 revision。调用 `POST .../impact` 快速预览。若 `truncated=true`，Web 会显示“分析全部调用方”。知识库服务也可以直接创建异步报告。两条路径共用符号消歧、关系类型、方向、置信度和测试过滤规则。

下例需要 Bash、curl 和 jq。环境变量 BASE_URL、TOKEN、KB_ID、GRAPH_ID、REVISION、TARGET_UID 由调用方提供。测试代码默认排除，需要时设置 includeTests。默认向上遍历三层，最多八层。只需函数调用关系时可增加 `"relationTypes":["CALLS"]`。跨仓库额外沿已登记的契约遍历。

```bash
set -euo pipefail
endpoint="$BASE_URL/api/v1/knowledge-bases/$KB_ID/impact-jobs"
auth="Authorization: Bearer $TOKEN"
body=$(jq -n --arg g "$GRAPH_ID" --arg r "$REVISION" --arg u "$TARGET_UID" \
  '{graphId:$g,revision:$r,targetUid:$u,maxDepth:3,crossRepository:true}')
job=$(curl -fsS -H "$auth" -H 'Content-Type: application/json' -d "$body" "$endpoint")
id=$(jq -er '.jobId' <<<"$job")
cursor=0
while true; do
  page=$(curl -fsS -H "$auth" "$endpoint/$id?cursor=$cursor&limit=200")
  case "$(jq -r .status <<<"$page")" in
    queued|running) sleep 1; continue ;;
    succeeded) ;;
    *) jq '{status,reason}' <<<"$page" >&2; exit 1 ;;
  esac
  if jq -e .partial <<<"$page" >/dev/null; then
    echo '契约可能已过期，不能声称已列出所有调用方' >&2
  fi
  jq -c '.items[] | {graphId,id,filePath,startLine,depth,relationType,via}' <<<"$page"
  cursor=$(jq -r '.nextCursor // empty' <<<"$page")
  [[ -n "$cursor" ]] || break
done
```

- 提交成功返回 202 和 Location。按名称查询出现同名方法时返回 200 和候选列表，未创建任务。提交参数不接受 offset 或 limit。
- GET 使用原提交令牌和相同知识库 ID，每页 1 至 200 条。每个符号按图谱和 UID 去重，保留一条最短路径的上一步 via。nextCursor 可能跳号，原样传回即可。直到 nextCursor 为空才读完。完成后的报告保留当时的版本和路径，后续索引更新不会重写它。
- `DELETE .../impact-jobs/{jobId}` 取消未完成任务。读令牌可提交、查询和取消自己的报告。网关若共享令牌，需要自行隔离终端用户。令牌轮换后原报告不可读。任务最后一次推进 24 小时后过期，包括其中的路径和符号副本。授权范围缩小时应同时处理历史报告的保留策略。
- 分批读取期间版本变化会使任务以 snapshot_changed 失败，重新搜索后再提交。跨库分析范围限定在同一知识库内的多张图，任一图或契约更新都可能使任务失效。单图且未启用跨仓库的查询只绑定该图版本。过期契约会跳过并标记 staleLinks、partial。
- 结果完整性限定在本次图谱、分析深度和过滤条件内。动态分发、反射、未建模的调用或未登记的跨仓库关系仍可能缺失。不要把零结果解释成“可以安全修改”。

## 异步调度

`cimigraph-api` 的后台线程推进报告。PostgreSQL 用事务级 advisory lock 限制整个集群同时推进一个批次，队列上限 100 个活跃报告，满时返回 429。该限额独立于 `graph-indexer` 的并行度。执行顺序按上次推进时间轮转。[API 入口](../../services/api/app.py)会启动该线程，无需额外 Pod。只调用 `create_app` 的测试或自定义程序需自行驱动 `reports.advance(app)`。

每批最多展开同一图同一深度的 128 个父节点，读取最多 500 条命中和一条探测记录。cimigraph_reports 保存任务进度、参数和快照，cimigraph_results 以稳定序号保存已发现节点，同时作为广度优先遍历队列和去重集合。单批事务提交进度和命中，异常退出会回滚这一批。下一副本可接手。查询结果翻页只读已物化的行。最终去重文件数按图谱和路径计算。高并发或超大结果仍需评估数据库容量、最终聚合和过期清理开销。

## 发布和增量规则

1. 从完整导出流核对记录类型和统计。按 500 条或约 512 KiB 切页。比较旧版本对应页，最多缓存 8 个变更页、合计 4 MiB 的新旧内容。小改动仍需读取完整导出，不能将它等同于只分析一个文件。
2. 若新增和删除合计不超过 128 条，按记录多重集合求差，保留平行边的数量。条件更新 revision、节点和关系差量、变化页、索引任务成功状态在短事务内提交。节点改名按一删一增计算，物理存储可复用。
3. 新图、投影格式不同或变更超限时，分批写入不可见的 storage_id。激活事务重新检查绑定、旧版本、暂存有效期和 `graph-indexer` 租约，切换目录指针。失败时保持原图。每页续期一小时，失联暂存过期后禁止激活。
4. 读请求通过目录定位生效数据，公开 graphId 保持不变。分页仍按 revision 拒绝过期请求。旧存储由 API 后台分批回收，每个事务最多删除 5,000 个节点或关系，或 32 个数据页。磁盘预算应同时容纳旧版、新版、报告和 WAL。

升级旧库请先阅读[部署步骤](deployment.md)。不要让旧版写入程序连接升级后的数据库。

## 引擎维护

九个必填字段保留在 BaseResolver。导入、工作区、类型形状、构造、限定名、继承、接收者和调用分别由八个子接口描述。ScopeResolver 组合这些协议，已有 provider 无需改写。R 的名称、导入解释、绑定、参数数量和导出匹配已抽入私有 [语义包](../../services/indexer/cimigraph/src/core/ingestion/languages/r/semantics/package.json)，有独立 TS 构建边界，其余解析器仍在主项目内。

从仓库根目录执行以下检查，需安装根项目和 cimigraph 依赖。

```sh
npm run build --prefix services/indexer/cimigraph
node services/indexer/cimigraph/tools/contracts/check.mjs
npm test --prefix services/indexer/cimigraph -- test/integration/resolver-coverage.test.ts
npm run build --prefix services/indexer/cimigraph/src/core/ingestion/languages/r/semantics
```

[能力清单](../../services/indexer/cimigraph/tools/contracts/capabilities.json) 固定每个成员的注册语言。新增或变更能力时审查对应语义测试，再用 check.mjs --write 更新清单。[技术债清单](../../services/indexer/cimigraph/tools/contracts/semantic-debt.json) 记录直接调用预算、退出条件及样例补偿数。静态检查按 AST 识别直接调用和常见的 model.scopes 访问，不能证明所有别名和外部消费者都已清零。十九种语言分别运行一个实际调用样例。删除补偿层还需要在更广语料库上关闭补偿后对比图谱。

## 运维诊断

```sh
cimigraph doctor --json --storage /path/to/.cimigraph --workers 2
cimigraph doctor --plan --storage /path/to/.cimigraph
cimigraph doctor --repair --storage /path/to/private/.cimigraph
```

默认 doctor 仍输出原有详细诊断。新增模式检查原生绑定、内存预算、锁文件、WAL 文件和未发布文件。workers 表示共享该内存限额的本地写进程数。缓冲池建议按可用内存的一半均分，仅供评估，进程环境和 K8S 配置不会被修改。

repair 仅限确认无人使用的本机私有目录，在取得独占锁后调用现有暂存清扫逻辑。检测到守卫、文件锁、待发布标记、目录符号链接或 Kubernetes 环境标记时会拒绝清扫。不要用于共享挂载。不会强制夺锁或清除活动数据库及其 WAL。若数据库打不开，保留故障现场，使用独立工作目录重新索引并验证新快照。
