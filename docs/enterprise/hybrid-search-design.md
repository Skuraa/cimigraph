# CimiGraph 企业版混合检索改造方案

**评审稿 · 基线 `125deb9f` · 旧引擎参考 `5d64256b`（`be5b6ce9^`）**

目标是让用户用“订单取消后在哪里退库存”找到代码位置，再通过原有调用链、上下文和影响分析确认业务过程。范围覆盖受管 Git 仓库、Web、HTTP 和 MCP。本文描述拟实施的改造，所有容量数字、调优参数和验收线均为试验起点。尚未选定生产 ES 小版本、Embedding 模型和集群规格。

> 本文保留设计阶段的方案和拟议接口示例。现行入口见[服务清单](service-naming.md)，任务响应以[索引协议](indexing.md)和 [API 实现](../../services/api/jobs.py)为准。实际部署中，`graph-indexer` 检出 Git，`search-indexer` 读取已发布的图谱快照。

## 1. 建议决策

| 决策 | 推荐做法 | 收益及代价 |
|---|---|---|
| 存储 | ES 同文档存 BM25 字段和一个向量，Neo4j 继续存关系，PG 管任务、版本和可见性，Redis 可选 | 一次限定检索范围，两路可以使用同一份文档。向量索引和文本写入共享 ES 资源 |
| 服务 | 复用 Node 镜像增加独立 `search-indexer` 角色，复用 Python 镜像增加检索路由，可独立扩容。沿用 PG 队列，增加独立 `search-index-gc` 角色 | 不引入新的消息中间件和常驻源码卷。若未来需要读取完整源码，检索索引器需按提交临时检出 |
| 发布 | 图发布事务同时写持久检索任务。ES 验证完成后再用短 PG 事务发布检索清单 | 图查询不依赖 ES 和推理。新图可能暂时仅支持符号与关系查询，不能静默返回旧检索结果 |
| 增量 | 先固定全量正确性基线，再启用输入指纹复用向量和不可变分桶复用 ES 文档 | 避免小改动重算全仓向量。修改一个文件仍可能重写同桶其他文档，需量化 |
| 排序 | Python 实现符号级 RRF，复用旧算法及用例，精确符号作为独立信号。图谱仅扩展少量最终候选 | 便于跨库去重、降级、解释和定量评估，应用承担少量合并工作 |
| 源码边界 | 默认保留现有元数据范围。按知识库显式开启受控代码检索，推理服务默认内网部署 | 完整代码 BM25 会产生新的源码衍生存储。只允许元数据的知识库无法获得等价的正文召回 |

**上线必须保持的约束**

1. 任何可返回的结果都属于请求有权访问的知识库和该次读取的活动图版本。即使回滚、分支强推、删除重建同 ID，也不串版。
2. 已发布文档不可由新任务原地覆盖。候选数据可写但不能被在线检索命中。查询端只信任 PG 可见清单。
3. 新增功能可按知识库停用。现有 `symbols/search`、`impact`、`trace`、`neighbors` 和图页接口保留现有契约。
4. 图发布成功与混合检索可用分别计时。用户可辨别未建好、已降级、没有匹配、结果不完整四种情况。

## 2. 现有架构与改造位置

### 2.1 对外统一 API，触发策略归上层平台

```mermaid
flowchart LR
    subgraph External["调用方"]
        Platform["知识库平台或业务系统"]
        UI["Web 控制台"]
        MCP["MCP 适配器"]
    end
    subgraph Service["CimiGraph 服务边界"]
        API["cimigraph-api"]
        PG[("PostgreSQL 任务与版本")]
        Graph["graph-indexer"]
        Search["search-indexer"]
        Query["检索与图谱查询"]
        Model["Embedding 服务"]
        Store[("检索存储适配器，首选 ES")]
        Neo[("Neo4j")]
        Cache[("Redis")]
        API -->|提交索引和读取状态| PG
        API -->|查询| Query
        Graph -->|领取任务并发布图版本| PG
        Graph -->|写候选图| Neo
        Search -->|领取内部工作并发布检索清单| PG
        Search -->|读取固定版本节点| Neo
        Search -->|离线推理| Model
        Search -->|写入代码块| Store
        Query -->|读取授权快照| PG
        Query -->|关键词和向量召回| Store
        Query -->|在线推理| Model
        Query --> Neo
        Query --> Cache
    end
    Platform --> API
    UI --> API
    MCP --> API
    Graph -->|临时检出| Git["受管 Git 或镜像"]
    GC["search-index-gc"] -->|对账| PG
    GC -->|回收| Store
    Admin["search-index-admin"] -->|开关与回填| PG
    Admin -->|初始化与检查| Store
```

所有外部业务操作都经统一 API。上层决定何时调用、按什么顺序接入哪些仓库。CimiGraph 只处理收到的业务请求，不感知实时、手工或定时触发模式。图中的 Git 是服务主动读取的数据源。索引器、模型、数据库、版本回收和对账均为内部实现，不开放独立的业务调度、BM25 构建或向量构建端点。

| 上层平台负责 | CimiGraph 负责 |
|---|---|
| 首次绑定、用户刷新、Cron、Webhook 监听和业务重试策略 | 授权、来源校验、请求幂等、返回 jobId |
| 批次编排、投递窗口、处理 429 和 Retry-After | 资源配额、内部排队、租约续期、失效任务恢复 |
| 按业务要求选择等待图就绪或完整检索就绪 | 自动判断跳过、全量或增量，构建图、BM25 和向量，校验、发布、回收 |

### 2.2 一次提交，一个外部任务标识

沿用 [jobs.py](../../services/api/jobs.py) 现有接口。对同一个知识库和图谱，调用方只发一次 `POST /api/v1/knowledge-bases/{kb}/graphs/{graphId}/index-jobs`，传 requestId、gitUrl、branch 和可选 full。无需增加触发方式、计划表达式、引擎或索引器参数。请求受理返回 202、jobId 和 Location。上层对同一业务事件用同一 requestId 重试，不同事件使用新的 ID。

通过现有 `GET /api/v1/knowledge-bases/{kb}/index-jobs/{jobId}` 查询。以下是**拟扩展的响应**，只新增字段，不要求旧调用方修改代码。

```json
{
  "jobId": "job-001",
  "status": "succeeded",
  "stage": "succeeded",
  "progress": 100,
  "revision": "r2",
  "overallStatus": "running",
  "search": {
    "revision": "r2",
    "status": "running",
    "stage": "embedding",
    "progress": 68,
    "ready": false
  }
}
```

- 现有 status、stage、progress 保留图任务语义。新增 overallStatus 代表本次请求所需的全部阶段。启用混合检索时，只有图已就绪且该 revision 的目标检索配置已发布，overallStatus 才是 succeeded。关闭检索时 search.status 为 disabled，整体状态沿用图任务结果。图 skipped 仍需检查同版检索是否完整。
- 将外部 jobId 关联到目标 revision、profile 和内部检索任务。同版本多个请求可共享一次检索构建。查询历史任务只读其绑定结果，不把更新的图谱进度挂到旧任务。未完成即被新版本取代时标记 superseded。已完成的历史任务保留完成事实，当前能否搜索另按活动版本判定。
- [现有 SSE](../../services/api/jobs.py) 在图任务终态关闭。旧订阅保持原语义，新订阅可在同一路径显式选择 `?scope=overall`，按整体终态关闭；也可直接轮询原 GET。图已发布后检索失败，保留可用图，整体标为 failed。现有取消、重试路由需扩展为按阶段处理，检索失败仅补建目标版本，不重复构图。共享工作只在不再有有效请求或发布需求时取消。
- [index-limits](../../services/api/jobs.py) 继续是管理员容量配置，普通调用方不依赖它。服务内部的租约、配额、GC 和故障恢复无需上层平台逐阶段触发。

### 2.3 当前代码的改造位置

| 现有位置 | 代码事实 | 拟改动 |
|---|---|---|
| [graph-index-attempt.js](../../services/indexer/enterprise/src/graph-index-attempt.js) | 相同提交可跳过，浅检出分支，构图资源不含 Embedding | 保留图分析配置。跳过时检查同 revision 的检索任务是否缺失，不把模型版本塞进图配置导致无谓重建 |
| [analyze-graph.ts](../../services/indexer/cimigraph/src/engine/analyze-graph.ts#L40) | 导出时移除 content | 继续保持。检索索引器 从指定提交按范围读取文件，禁止假设图内存在完整方法源码 |
| [projection.js](../../services/indexer/enterprise/src/projection.js#L29) | 受管图的投影行号已转换为 1 基，原始图页仍是 0 基 | 复用 node.id、名称、类型、测试标记和路径。读取原始图页按 lineBase 转换一次，传给旧分块器用 0 基，公共 API 统一 1 基闭区间 |
| [catalog.js](../../services/indexer/enterprise/src/catalog.js#L181) | revision 在 publish 内生成，激活指针与 onPublish 同事务 | 在已有 onPublish 回调里用收到的 revision 写检索任务，和 queue.complete 一起提交。增加精简目录列和变更序号 |
| [graph-versions.js](../../services/indexer/enterprise/src/graph-versions.js) | 当前回收依据 expires 和版本行锁 | 补构建租约和回收状态。独立 GC 与原清理入口必须采用相同条件，防止旧索引器 删除受保护图 |
| [graphs.py](../../services/api/graphs.py)、[reads.py](../../services/api/reads.py) | pin 读取 g.*，跨图请求解析含文件清单的 metadata | 新建轻量目录查询。把 link_revision、commit_sha、source_id 和版本指针独立读取，fileManifest 逐步迁到按版本存储的文件表 |
| [analysis.py](../../services/api/analysis.py)、[auth.py](../../services/api/auth.py) | 同步分析在 PG 事务内执行，已有知识库鉴权 | 单独注册搜索 Blueprint，复用鉴权，先取短快照再释放连接。独立超时、限流、缓存前缀和字段权限 |
| [mcp-adapter/src/api.js](../../mcp-adapter/src/api.js#L93) | MCP 仅映射 HTTP 操作 | 增加 code_search 与检索状态工具，结果提供可直接传入现有工具的 graphId、revision、原始 uid |

## 3. 旧代码复用清单

旧路径均相对于 `5d64256b:cimigraph/src/core/`。优先提取纯函数到 `services/indexer/cimigraph/src/core/retrieval/`，以当前 Tree-sitter 和 shared 类型为边界。按文件审查差异并保留来源、许可证和测试，不恢复整套本地 CLI、数据库、模型安装器和 MCP 服务。

| 旧模块 | 复用方式 | 必须调整 |
|---|---|---|
| `embeddings/line-index.ts` | 当前同名文件的 Git blob 与旧版一致 | 沿用现文件，测试大文件、CRLF、Unicode 和空文件 |
| `ast-utils.ts`、`character-chunk.ts`、`chunker.ts`、`structural-extractor.ts`（均在 embeddings 下） | 迁回节点分块、声明提取、AST 失败回退 | 适配当前解析器、类型和内存预算，逐文件释放语法树。避免同时向量化整个类和每个完整方法造成重复 |
| `embeddings/text-generator.ts`、`embedding-inputs.ts`、`types.ts` | 复用 generateEmbeddingText、iterateEmbeddingInputs 的流式迭代及上下文防重叠 | 简化配置，保留文本模板版本，模型 tokenizer 再校验输入长度。旧字符上限不能代替 token 上限 |
| `embeddings/source-reader.ts` | 迁回范围裁剪和 Notebook 处理逻辑 | 移除旧 storage/embedding-job、repo-meta 依赖。注入只读临时检出目录和带内存预算的文件读取器。校验 Git blob、路径和范围 |
| `search/cjk-segmentation.ts` | 复用汉字二元分词及测试用例 | 明确开启策略，Python 查询端通过同一组输入输出样例验证。旧实现覆盖基本汉字区，单字及其他文字需独立测试 |
| `embeddings/http-client.ts`、`embedding-identity.ts` | 提取超时、限流、批量、响应校验及模型身份逻辑 | 去掉本地 ONNX、设备、旧 shared 依赖；在线 Python 与离线 Node 按同一模型规范处理文档和查询前缀 |
| `search/hybrid-search.ts` | 迁移 mergeWithRRF 的公式和测试到 Python | 旧键为 filePath，会合并不同仓同名文件。改用知识库、图版本、节点的组合键 |
| `search/bm25-index.ts`、`lbug/vector-store.ts`、`embeddings/vector-publication.ts` | 保留行为用例、字段语义和一致性用例 | 旧实现绑定 LadybugDB、本地文件或快照，改由 ES 适配器和 PG 发布协议承接 |

复用入口可用 `git show 5d64256b:cimigraph/src/core/embeddings/embedding-inputs.ts` 查看。首批移植 `cimigraph/test/unit/` 下的 chunker、embedding-inputs-lazy、text-generator、cjk-segmentation、hybrid-search、http-embedding-concurrency 和 http-embedding-response-budget 用例。以旧版输出为对照，记录因分组、权限、行号和模板变化而有意修改的断言。现阶段仅核对了历史代码与依赖，尚未完成编译兼容验证。

## 4. 控制面、发布与回收

### 4.1 PostgreSQL 逻辑表

沿用 `cimigraph_graphs` 作为活动图的唯一来源。以下为逻辑表设计，实施时统一加 `cimigraph_` 前缀，在 [schema.sql](../../services/db-migrate/schema.sql) 增量迁移。避免把大清单或向量塞进图目录。

| 表 | 主键和关键列 | 访问与约束 |
|---|---|---|
| search_profiles | profile_id、kb_id、model_digest、dims、metric、tokenizer、prompt_ver、chunk_ver、analyzer_ver、policy_ver、targets | 配置不可变，targets 保存各路检索的存储目标引用。每库有当前和可选影子配置，详见第 9 节 |
| search_jobs | job_id、kb_id、graph_id、source_id、revision、storage_id、commit_sha、profile_id、state、owner、lease_until、attempt、next_run、cancel_requested、checkpoint | 唯一 (kb_id,graph_id,revision,profile_id)，失败后在同一逻辑任务创建新尝试。按 state、next_run 部分索引；在途尝试按 storage_id 索引 |
| search_job_links | (index_job_id,profile_id)、search_job_id、revision、required、outcome | 关联外部任务与内部构建，复用同版检索任务。整体状态只聚合本次请求必需的阶段，影子回填不计入 |
| search_manifests | manifest_id、kb_id、graph_id、revision、profile_id、state、expected_chunks、verified_chunks、created_at、retire_after | 同版本可多次尝试，每次新 manifest_id。已发布内容不可变 |
| search_heads | (kb_id,graph_id,profile_id)、revision、manifest_id、state、updated_at | 必须和活动图 revision、来源、配置匹配才可见。保留上次有效清单供下一轮复用，但不用于跨版本返回 |
| search_manifest_parts | (manifest_id,bucket_no)、part_id | 对 part_id 建反向索引。一个清单的一个桶只能选一个物理分区，可被不同清单共享 |
| search_parts | part_id、kb_id、graph_id、profile_id、bucket_no、digest、target_refs、state、doc_count、delete_after | part_id 全局唯一，写入前登记物理目标。回收时先锁行再检查引用 |
| search_files | (part_id,path_key)、blob_oid、symbol_digest、input_digest、chunk_count、chunk_map_ref | 每个物理分区仅存一份文件摘要。块映射可由 ES 中的旧分区批量取得，不逐块写 PG |
| search_epochs | kb_id、generation | 图发布、解绑、删除、检索切换、契约或策略变化都在本事务递增。缓存以 generation 隔离，Redis 不掌握发布权 |

建议把 `search_jobs` 自身作为持久化事务发件箱。PG 事务内插入唯一任务就足够，无需另发消息。候选任务的 graph_id 不能单独代表归属。删除或解绑后先断可见性并登记清理，不能通过级联把唯一的清理线索删除。

### 4.2 正常执行顺序

1. Node 在发布活动图 R2 的同一 PG 事务里写入检索任务与外部 jobId 关联，保存确切 commit、source_id、storage_id、目标配置和工作量估算，递增 generation。提交失败则一起回滚。图完成后顶层 status 仍为 succeeded，检索未就绪时 search.status 为 pending，overallStatus 为 running。跳过构图时也要在确认当前版本的事务内补查或创建检索任务。
2. 检索索引器 按租户配额短事务领取任务，使用 `FOR UPDATE SKIP LOCKED` 和每次不同的 owner。先锁定目标版本行、确认仍活动，再登记有时限的构建保护；回收器在同一锁序下排除有效保护。长时间推理期间不持有 PG 事务。
3. 按来源白名单临时检出任务中的 commit，显式比对 HEAD。优先使用受管镜像或保留引用。远端不允许取历史 SHA 且无法复现时报告 `commit_unavailable`，禁止替换为最新分支。按版本流式获取图页，索引节点和源码都来自 R2。
4. 将节点清单按桶落到受限临时文件，逐桶生成摘要。只对需要改写的桶构造文档、复用或生成向量、写入全新 part_id。父进程独立续租，计量 Git、磁盘、分块、推理、Bulk 和校验耗时。
5. 所有 Bulk 条目成功且搜索可见后核对每个新桶的 ID 集合摘要、数量、必填向量数量、来源和抽样检索。核对复用桶仍处于可引用状态。记录因排除策略、无源码或语法失败而跳过的数量，不能把异常丢块记成完成。
6. 在短 PG 事务内按固定顺序锁图、任务、候选清单，校验 owner、租约、取消位、活动图 revision、source_id、目标配置及预期旧 head。更新 search_heads、任务完成态与 generation，再将旧清单标记为可延迟回收。任何条件失效都不激活，失败候选进入清理队列。
7. 清理临时 checkout，释放构建保护。应用崩溃由租约到期恢复，已封存且校验过的桶可继承。对不确定是否还有写入的半成品使用新 part_id，迟到请求无法改写新版本。

**示例。** R1 可检索时发布 R2，R1 立即退出当前检索，R2 在 pending 期间只能走当前图的结构化查询。若此时 R3 已发布，R2 完成校验也不能激活。R3 可以从 R1 的已验证内容复用未变化的桶，最终只返回 R3 的 uid、行号和 commit。

若业务要求“任何时刻图和完整检索必须同时可用”，可为特定知识库启用严格模式。将图候选保留为 staged，候选图和检索都验证成功后，由独立协调器在一个 PG 事务切换两个指针。等待期间继续读 R1。必须扩大候选图保护、改造现有 onPublish 及一小时任务生命周期。初期不启用此模式。

### 4.3 回收与故障恢复

- 独立 GC Deployment 运行，不依赖图谱索引器 空闲。Neo4j 清理保留现有版本锁，增加构建保护。先升级全部清理入口，再启用新生产者。ES 只回收无有效清单和构建引用的分区；按排序锁分区，回收态拒绝新引用。
- API 采用短快照和返回前复核。回收宽限例如 10 分钟，须超过最大请求时限、重试和取消窗口。应用超时后丢弃迟到结果。需长时间保留旧版本的作业另登记显式读租约。
- ES 清理按物理索引和 part_id 限速删除，检查失败条目和残留，确认后才删除 PG 记录；预留段合并空间。对已失效写者延迟复查，孤儿扫描按来源和时间隔离。定期对账 PG 可见清单与 ES 数量，异常时将对应范围设为不可用并重建。
- 解绑、知识库删除、权限或正文保留策略收紧，先在 PG 禁用并递增 generation，撤销在途任务，失效缓存。再清理在线及影子索引、向量复用数据、临时文件，并按保留政策处理快照。
- 灾备恢复先停发布和 GC，核对 PG 图指针与 Neo4j，随后逐清单验证 ES。缺少检索数据可按原 commit 重建，不能用别的版本填补。保留 Git 历史和模型制品是可重建的前提。

## 5. 增量索引的具体算法

### 5.1 三种粒度单独计量

**图谱重建**沿用现有逻辑。Neo4j 当前不会因为 ES 增量而自动增量化。**向量增量**按有效模型输入复用。**ES 增量**按不可变桶复用。监控分别展示分析文件数、重新推理块数、ES 新写文档数，不能只用一个 incremental 标签。

- 初次全量记录 Git 树中规范路径和 blob OID。当前图谱索引器 已有浅检出和 ls-tree，建议改用流式 NUL 分隔读取，规避一次缓冲 64 MiB 上限。仅使用新树和历史清单即可识别增删，无需假设 depth=1 存在父提交。
- 按 `bucket_no = stableHash(仓内规范路径) mod B` 分桶。路径保留大小写和目录语义，禁止越界；桶数和哈希版本固化到配置。小仓 B=1，中型仓可试 16–64，大仓按每桶约 500–2000 块试算。桶是 ES 的逻辑过滤字段，不能每桶创建一个索引或分片。
- 文件摘要覆盖路径、blob OID、已排序节点的原始 UID、类型、签名、范围、所属类、测试标记及参与构造输入的跨文件信息。桶摘要覆盖配置及按固定顺序编码的文件摘要。即使 blob 未变，节点 ID 或跨文件上下文变化也会触发重算。凡未纳入摘要的依赖都禁止用于生成文本。
- 变化桶内按旧清单批量读取旧文档的块标识、输入指纹及需要的向量。定义 `vectorKey = H(知识库与来源隔离域, 模型制品摘要, tokenizer, 文档前缀, 归一化, 维度, 最终输入字节)`。键和模型规范完全一致才允许复用；行号或 commit 未进入输入时无需重算向量，但 ES 位置字段仍需更新。禁止跨租户复用。不要假设 ES 普通 _source 返回向量，按选定版本验证显式向量读取及精度，无法可靠读取时重算。见 [Elastic 向量存储说明](https://www.elastic.co/docs/reference/elasticsearch/mapping-reference/dense-vector)。
- 未变化桶沿用旧 part_id，仅新增 PG 清单引用。变化桶分配新 part_id，写入该桶所有仍有效的块。删除文件不产生新文档，空桶直接省略。重命名按旧路径删除与新路径增加处理。全新的清单不能带入已删桶。
- ES 文档 ID 使用 `H(part_id, node_uid, chunk_ordinal, subpart_ordinal)` 的定长编码，输入用规范序列化。文档不写死活动 revision 和 commit；由快照将 part_id 映射回当前 revision。复用校验必须保证节点 ID、路径、行号和检索内容与当前图完全相符。
- 模型、维度、切分算法、分析器、策略改变时生成新 profile；同一 Git 提交也必须触发检索重建。向量空间不同则新建索引并影子回填；仅检索权重变化时切换排序配置和缓存版本即可。

### 5.2 用写入放大决定桶数

假设 m 个文件的改动独立且均匀落入 B 个桶，预期触及桶比例为 `1 − (1 − 1/B)^m`。各桶大小相近时可粗估 ES 重写比例。下表是数学估计。

| B | 改 1 文件 | 改 10 文件 | 改 100 文件 |
|---:|---:|---:|---:|
| 64 | 1.56% | 14.57% | 79.30% |
| 256 | 0.39% | 3.84% | 32.39% |
| 1024 | 0.10% | 0.97% | 9.31% |

例如 12.8 万块、256 桶、改一个文件，平均重写约 500 块，只对新输入推理。实际按块数和字节统计受影响比例；超大单文件或集中目录可能显著偏离。若 70% 以上文档受影响，可走顺序全写、继续复用向量，阈值以压测为准。

桶越多，查询过滤列表越长。先给单请求设置 4096 个 part_id 的试验预算并记录过滤字节，远低于 [ES terms 查询默认上限](https://www.elastic.co/docs/reference/query-languages/query-dsl/query-dsl-terms-query)。超预算时由服务端按物理索引和分区做有限并行，分组合并候选并评估召回偏差；仍超过时要求缩小范围，不能静默丢图。对超大知识库优先重配桶数或单独索引，并压测 kNN 过滤选择性。禁止退化成先全库检索再过滤。

## 6. ES 文档、分词和查询

### 6.1 最小文档契约

ES 采用固定版本的自管集群或已有受管集群。生产前锁定服务端与客户端兼容版本，在相同小版本验证 mapping、kNN、批量写入和向量取回。建议按模型空间、数据隔离域、分析器版本和容量池建立有限数量的物理索引，共享集群中的大型或严格隔离租户按需专用索引。索引名、路由和 part_id 均由服务端决定。

| 字段 | ES 类型 | 用途 |
|---|---|---|
| kb_id、graph_id、source_id、part_id、profile_id | keyword | 服务端强制过滤和归属检查；part_id 跨图全局唯一 |
| node_uid、node_key、path_key、kind、language | keyword | 原始 UID 用于调用 API，node_key 与现有 projection.key 对齐。超长原始 UID 仅保存不索引，匹配走定长键 |
| file_path、name、class_name、signature | 受限显示字段，按需 keyword 或 text | 过滤、定位和解释，超长标识符受控处理 |
| start_line、end_line、chunk_ordinal、subpart_ordinal | integer | 位置和稳定去重，必须属于对应节点范围 |
| is_test、content_mode | boolean、keyword | 沿用 testFile 及现有 includeTests 语义，区分可用范围 |
| name_exact、name_terms、path_terms、signature_terms、body_terms | keyword 和 text | 精确名称、标识符、目录、签名、注释和代码检索。正文受策略控制 |
| vector_key、doc_digest | keyword | 复用、幂等和校验，不返回客户端 |
| embedding | dense_vector | 明确 dims、similarity 和 index 设置，示例采用 cosine，取决于模型约定 |

将 `dynamic` 设为 strict，字段白名单控制入库和响应。每个可检索的方法、函数按 AST 语句块切分，类以声明与成员摘要为主，避免大类正文重复命中。无符号文件仅在允许类型且可绑定真实 File UID 时入库。排除二进制、依赖目录、构建输出、凭据及超限文件，记录原因。行号不可信的 Notebook 使用可信节点范围并标注定位精度。

**两种存储策略。** `metadata` 只对既有符号、类型、路径等许可元数据分词和向量化。`code` 在允许时加入签名、注释、代码片段和语义上下文，先执行秘密过滤和文本截断，再交给内网模型和 ES。默认不向客户端返回正文，MCP 只获得定位与匹配证据。即使关闭原文返回，倒排词项、向量、缓存和备份也按敏感代码衍生物管理；正文模式需业务侧确认存储范围、权限和清除周期。禁止使用未经授权的外部模型。

**词法处理。** 规范化 `rollbackTransaction` 为完整小写名称及 `rollback transaction`，支持 snake_case、缩写、包路径和数字边界。中文“采购订单”生成“采购 购订 订单”。双方先做一致的预分词再走 whitespace 分析器，完整标识符单独存 keyword。保持原始大小写用于展示。首轮用名称 6、签名 4、路径 2、正文 1 的字段权重，精确名称额外提权。ES text 的相关性沿用 [BM25](https://www.elastic.co/docs/reference/elasticsearch/index-settings/similarity)，必须测中文单字、复合标识符、不同仓库同名类和长文件偏差。

### 6.2 请求接口

新增 `POST /api/v1/knowledge-bases/{kb}/code/search`。保留现有符号查询，定位已知方法时优先使用它。按第 2.2 节在现有任务 GET 和订阅中提供检索阶段、覆盖率、排队时间和脱敏错误码，图谱详情可附当前检索就绪状态。无需额外的检索调度或状态端点。

```json
{
  "query": "取消订单后在哪里退库存",
  "graphIds": ["order-service", "stock-service"],
  "mode": "hybrid",
  "includeTests": false,
  "limit": 10,
  "allowPartial": true,
  "expand": false
}
```

- query 限 1–2000 字符并检查模型 token 数；limit 1–50。mode 支持 lexical、semantic、hybrid。可选 snapshot 用于后续一致性检查。禁止客户端提交 ES DSL、索引名、模型 URL、物理版本、任意 Cypher 或绕过 ACL 的过滤参数。
- 默认 allowPartial=false。显式请求的图不存在或不属于授权范围时按现有 API 规范拒绝。图未就绪且不允许部分结果返回 503 和 Retry-After；允许部分结果时仅查询已激活图，列明缺失范围。全未就绪时返回 503。旧 snapshot 冲突返回 409；租户超限 429。空结果成功仅用于正常执行后无命中。
- 单图支持传入 revision，跨图按 snapshot 校验。搜索首版只支持 Top K，避免深分页。需要翻页时缓存有序候选 ID 并绑定身份、快照与 TTL，禁止对不同请求随意复用游标。

```json
{
  "knowledgeBaseId": "shop",
  "snapshot": "s_42",
  "requestedMode": "hybrid",
  "effectiveMode": "hybrid",
  "partial": true,
  "coverage": {"requested": 2, "ready": 1},
  "unavailable": [{"graphId": "stock-service", "reason": "index_pending"}],
  "items": [{
    "graphId": "order-service", "revision": "r2", "uid": "Method:OrderService.cancel",
    "name": "cancel", "filePath": "src/OrderService.java",
    "startLine": 42, "endLine": 64,
    "sources": ["lexical", "semantic"], "ranks": {"lexical": 2, "semantic": 1}
  }]
}
```

### 6.3 在线流程

1. Python 验证令牌、知识库、图范围和策略。用短 PG 快照读取允许范围、generation、当前 profile 和 heads，按 generation 缓存不可变清单，避免每次读取全部文件或桶。查询端生成 `snapshot = H(kb, 排序后的图与版本和清单, 策略版本, 排序配置)`。分配租户额度后释放 PG 连接。
2. 缓存键包含有效权限范围、snapshot、查询规范化摘要、测试筛选、模式、模型、扩展选项、limit 和部分结果策略。命中也要验证权限和版本。缓存中不存源码，合并相同在途请求，TTL 加抖动。降级结果不能污染完整结果缓存。
3. 并行启动词法检索与在线查询向量生成。向量就绪后执行 kNN。两路均使用完全一致的知识库、授权图、profile、可见 part 集、测试及语言限制。BM25 放在 bool.filter，向量放在 knn.filter 做[候选生成前过滤](https://www.elastic.co/docs/reference/query-languages/query-dsl/query-dsl-knn-query)。多图时必须确认每个 part 属于当前图；返回时再做一次归属检查。
4. 以 limit=10 为例，先尝试各取 80 个块，k=80、num_candidates=320，按准确率和 P99 调整。每路先把同一节点的多个块折叠成最佳名次，再从 1 排名。按 `(kb, graph_id, revision, node_uid)` 融合。推荐 `RRF(d) = Σ 1/(60+rank_i(d))`，未命中的路贡献 0。相同分数优先完整标识符命中，再按 graph_id、node_uid 稳定排序。保留各路排名和最佳命中位置，不把 RRF 分数当置信概率。见 [RRF 说明](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/reciprocal-rank-fusion)。
5. 若展开，仅对前 3–5 个节点按 storage_id 分组批量读取一跳，每节点限制 10 条，绑定同 revision。直接使用现有 UID 的摘要查 Neo4j；不得每个命中单独跑完整 impact。查询完成前复核 PG generation 和授权范围，变化时优先复核涉及图，必要时预算内重试一次或 409。扩展超时保留检索结果并明确标记。
6. Redis 故障时有界回源。在线模型故障且混合模式允许降级时返回 lexical 并标注原因；semantic 模式不能伪装成功。ES 超时、分片失败、候选不完整时按 allowPartial 处理，不能静默返回完整状态。ES 整体不可用时保留原图接口，前端可明确切换为符号搜索。PG 无法确认当前权限与版本时拒绝搜索。

[配套 ES 请求示例](hybrid-search-smoke.http) 用 3 维人工向量和三个测试文档验证两路过滤，包含旧版本和其他知识库的干扰项。仅限独立测试索引，不代表真实模型的相关性。

## 7. 大批量接入和高并发

### 7.1 控制导入速率

- **上层投递。** 批次编排放在调用方。调用方按业务窗口分批调用统一索引 API，使用稳定批次 ID 和 graphId 派生 requestId，遇到 429 遵循 Retry-After。CimiGraph 不需要接收批次计划。当前新库默认全局运行 2 个、每知识库运行 1 个、等待 100 个；即便检索写入很快，图构建也可能先成为瓶颈。
- **内部执行。** 独立检索配额按知识库轮转，按预计块数设置小仓和大仓通道。新 revision 使旧待执行任务 superseded；在途任务按桶检查撤销，完成前仍以 PG 条件为准。只合并同图同版同配置的等价工作，保留各个外部 jobId 的关联、强刷语义和审计记录。
- **内存与断点。** 流式读原始图页，按桶落临时清单，不在堆中保留所有文本和向量。限制单文件、单批 token、字节和总在途请求。初始每个检索索引器 同时处理 1 个仓库，2 个 Bulk 在途；超临时盘预算提前停止并分配更大资源池。按已封存桶记录断点，每批校验输入序号、返回数量、维度、有限值和非零范数。
- **推理。** 配置在线和离线独立队列及并发配额，先预留在线能力。离线起测每批 16–64 个片段且受 token 总量约束，按模型延迟调整。超时和 429 退避，超长输入重新切分，维度或模型不符直接隔离，禁止用零向量占位。
- **ES。** 从每批 100、200、400 条逐级测试，同时限制约 2–5 MiB 的请求字节。稳定 ID 重放相同内容，检查每项状态而非只看 HTTP 200。只重试 429、暂时性 5xx 和传输失败条目；400 映射错误隔离，未解决前禁止发布。指数退避加随机抖动，重试预算耗尽则进入待处理状态。见 [Bulk API](https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-bulk) 和 [写入调优指南](https://www.elastic.co/docs/deploy-manage/production-guidance/optimize-performance/indexing-speed)。
- **搜索可见性。** 常态 Bulk 不逐条强制 refresh。通过正常刷新后按 part_id 校验可搜索集合，设置超时。独占离线新索引可调整刷新间隔，完成后恢复、统一刷新并核验副本。禁止在共享线上索引全局关闭刷新。见 [刷新参数](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/refresh-parameter)。
- **反馈控制。** 持续监测检索 P95/P99、ES 拒写、节点磁盘及段合并、模型队列和 PG 等待。超过阈值时优先压低离线并发或暂停回填，稳定多个窗口后逐步恢复。检索索引器扩容同时受下游剩余能力和每租户预算约束。

### 7.2 在线资源隔离

| 资源 | 建议初始控制 | 观测与处置 |
|---|---|---|
| API | 首轮每 Pod 独立搜索并发 8–16，按知识库和令牌公平准入。应用设置总截止时间，例如 1.5 秒 | 当前 3 个 Pod 的分析名额合计 96，不能直接给检索复用。CPU 饱和或队列过长时限流，必要时独立部署同镜像搜索角色 |
| PG | 获取快照与结束复核各一个短事务；避免为每个线程池额外开满连接 | 原 API 池上限稳态 111、滚动增加一副本时 148，另核算索引器、迁移和运维余量。按实际 max_connections 分配 |
| ES | Python 进程复用客户端和有界连接池，限制单查询跨池扇出与最大候选数。每路设置剩余预算 | 查询超时、分片错误、向量召回、过滤规模、节点 CPU、磁盘延迟。禁止每个仓库发一组独立 HTTP 请求 |
| Embedding | 在线短请求优先，离线批量独立限速。模型支持时使用小窗口动态合批 | 分开统计排队、推理、有效 token/s、模型错误率、在线降级率和离线吞吐 |
| Redis | 版本隔离，查询向量按知识库与模型分域短缓存，结果只缓存小型 ID 与证据 | 缓存失效时按租户合并相同请求，限制击穿；不得依赖未经复核的缓存授权 |
| Neo4j | 搜索默认不扩展图谱，扩展独立限额及超时 | 图写入、GC 期间同时测在线遍历，禁止把完整内容再写一份到图数据库 |

新增 ES 不加入现有图 API 的全局 readyz 强依赖。独立搜索部署单独做就绪检查。HTTP 层、下游客户端和模型服务不能分别无限重试。查询端超时即停止启动新工作，回收在途资源。请求日志只记录 request_id、耗时、计数和原因，关闭可能记录源码、查询原文及向量的调试日志。

### 7.3 容量示例

假设 500 仓，每仓 2 万个合格代码块，共 1000 万块。要求 8 小时首轮完成，先忽略图分析耗时和重试。

| 预算项 | 估算 | 工程含义 |
|---|---:|---|
| 检索入库速率 | 10,000,000 / 28,800 ≈ 347.2 块/秒 | 取整至少 348，另留 30% 余量约 452 块/秒；从图就绪到最后期限的实际可用时间可能更短 |
| 离线推理 | 平均每块 256 token 时约 8.89 万 token/秒 | 按真实模型的批量吞吐核算实例数；含 30% 余量约 11.56 万 token/秒 |
| 向量原始数据 | 1024 维 × 4 字节 × 1000 万 ≈ 40.96 GB | 1 副本约 81.92 GB，双代全量并存约 163.84 GB。均未含文本、倒排、ANN、日志和合并空间 |
| 图谱吞吐 | 假设每仓 5 分钟，500 仓 / 8 小时 | 理想情况下约需 6 个并行图任务。单知识库配额也需相应调整，先验证 Neo4j 实际写入能力 |
| 在线并发 | 假设 100 QPS，平均延迟 0.35 秒 | 平均约 35 个在途请求，余量按峰值、缓存未命中和故障下的实测分布确定 |

用代表性数据写入 1% 和 10% 样本，记录主分片字节/块、复制倍数、峰值候选比例、删除后合并占用、故障重建时间、查询热工作集。按可用区故障和磁盘余量反推节点数。不要从纯向量字节推导机器规格。另见 [Elastic kNN 工作集和文件系统缓存](https://www.elastic.co/docs/deploy-manage/production-guidance/optimize-performance/approximate-knn-search)。

## 8. 实施顺序与验收

### 8.1 可独立合并的工作包

| 顺序 | 代码位置与交付 | 放行条件 |
|---|---|---|
| 1. 契约和复用基线 | indexer/cimigraph 的 retrieval 模块、旧用例和中英双语样例；明确代码保留级别、模型、ES 版本 | 分块、文本、行号、符号身份可重复，机密和排除路径不入索引；同模型在线与离线向量契约通过 |
| 2. 任务与空运行 | db-migrate/schema.sql、indexer/enterprise/src/catalog.js、graph-index-attempt.js、graph-versions.js、api/jobs.py、graphs.py；增加检索开关、对账与 GC | 关开关时兼容原 API。图提交与任务一致；跳过、解绑、删除、超时和重复投递均有测试 |
| 3. 全量闭环 | 新增 search-indexer.js、search-index-attempt.js、search-index-builder.js、search-index-queue.js、写入和维护适配器（首版 es-writer.js）及 profile 管理；按第 9 节约束接口 | 单仓能从精确 commit 重建；任何未验证数据不能被搜到；429 和部分批次失败可恢复 |
| 4. 在线查询 | api/search.py、search_catalog.py、retrieval.py、独立召回适配器、app.py、requirements.txt，更新 OpenAPI、MCP、Web 客户端 | 两路过滤、融合、降级通过。实时与定时调用使用同一请求格式，GET 和 SSE 整体终态一致，旧订阅仍按图终态关闭 |
| 5. 增量与容量 | 加入分桶、向量复用、限流回馈、独立 GC、批量回填和指标 | 实际调用模型的块数与预期新键一致；增量与全量数据集等价，ES 写入放大可量化；高并发时旧版本被持续回收 |
| 6. 灰度上线 | deployment.yaml 新角色、Secret、资源与网络策略、独立索引模板部署任务和恢复手册 | 影子对比通过后按知识库 1 个、5%、20%、100% 扩大；每轮覆盖一次正常更新、回滚和故障演练 |

ES 初始化使用独立受限部署任务，避免每个 Backend Pod 启动都修改索引模板。读、写、建索引及回收身份分离。应用容器通过 Secret 获取内网地址和身份；不可通过 Web/MCP 提交外部推理地址。现有 [部署清单](../../deployment.yaml) 没有 ES 和模型服务，需另外准备生产可用集群、持久存储、备份和推理资源。

### 8.2 存量回填和回退

1. 新表和兼容字段先行。只对已开启知识库产生任务。以游标扫描当前受管图，固定 revision 和 commit，逐批入队。回填过程中正常更新优先，按唯一键去重并撤销过时任务。图任务 skipped 也能单独补齐检索。
2. 可复现提交直接复用当前图页。历史缺少原始提交、页节点或行号时，标记缺失原因，走受控重建。手工 PUT 的非受管图没有 Git 来源，首版仅支持原符号能力，显式报告不支持正文检索。
3. 模型升级用新 profile 和物理索引，旧 profile 继续读，双写新 revision 的任务。追平后校验活动版本清单，在 PG 切知识库配置和 generation。保留旧配置并持续维护到回退窗口结束。
4. 回退先停新 profile 投递或关功能开关。有同 revision 的旧配置才切回，否则回到现有符号接口。暂停删除相关分区，保留任务证据，禁止仅回切 ES 别名导致 PG 版本错配。

### 8.3 质量、并发和故障门槛

- **正确性。** 固定仓库连续提交，覆盖仅改行号、签名变化、同名重载、跨仓同路径、文件改名/删除、测试路径变化、空图范围、分支回退和模型升级。比较全量与增量的有效文档集合、输入摘要、UID、行号及版本。向量数值按模型容差，近似检索按 Recall@K 评估，不能要求 ANN 排名逐项完全一致。
- **隔离。** 让其他知识库和旧版本拥有更强关键词和更近向量，逐路断言无泄漏。覆盖缓存、解绑、权限收紧、重建同 graphId、查询中途发布和回收。串库、串版、半成品可见、已删除节点误返回均为零。
- **检索质量。** 建议先标注 200 条以上真实业务问题，覆盖中文业务描述、英文标识符、错误信息、同义词、同名方法和无答案。对比原 symbols/search、单 BM25、单向量、RRF、RRF 加图扩展。按业务类别分别报告 Recall@10、MRR@10、nDCG@10、无结果率及错误引用率。试点门槛可设自然语言 Recall@10 高于最佳单路 5 个百分点，已知符号 Top1 不低于原接口；持出集单独复核。
- **负载。** 固定生产同规格环境，按 10 万、100 万、1000 万块扩展，区分单图和大知识库。并发 8/16/32/64/128 阶梯及固定到达率，交叉冷热缓存、首次导入、频繁小更新、批量改名、报告与 GC。测至少一个 24 小时长稳周期。初步目标为目标 QPS 下无图扩展混合查询 P95 ≤ 800 ms、P99 ≤ 1.5 s、非预期 5xx < 0.1%，原图查询 P95 增幅 ≤ 20%。单列 429、部分结果和降级率，不能用拒绝流量掩盖延迟。
- **恢复。** 在 Bulk 局部失败、刷新前后、PG 提交回执丢失、检索索引器失租、模型故障、Redis 清空、ES 分片不可用、旧桶被共享时注入故障。检查候选不可见、任务能恢复、旧写者无发布权、被引用桶不删除，停止导入后积压可排空。
- **可观测性。** 同时报出 Git 提交到图可用、到混合检索可用两段延迟，图覆盖率、块覆盖率、最老等待时间、租约丢失、每阶段耗时、每千块推理成本、真实复用率、ES 改写字节、回收积压及每种降级原因。延迟、覆盖率、拒绝率三者一起验收。

### 首轮立项需确定的输入

以真实样本确定每仓有效块数、平均和 P95 token、日变更文件及热点知识库规模、目标查询组合和导入窗口。与数据负责人确定是否允许可检索正文、推理边界和备份保留期。确定模型与 ES 版本后再冻结资源预算。以上信息缺失时仍可先推进契约、复用验证、任务状态和独立测试数据的闭环。

## 9. 后续将 Elasticsearch 切换为 Milvus

### 9.1 改动范围与选择

**建议先实现 ES，首版把检索引擎依赖集中在写入、召回和维护三个适配器中。** 当前仍在方案期，预留这些边界成本较小。将来完整替换预计是中等规模的开发改动，数据回填、检索质量对齐和生产切流的工作量可能更大。无需让 API 调用方选择引擎，无需同时维护两套线上集群作为首版的前置条件。

| 路径 | 开发改动 | 主要成本与选择依据 |
|---|---|---|
| ES 保留 BM25，Milvus 仅承担稠密向量 | 中等 | 延用 ES 的多字段相关性。新增两套存储的写入、就绪校验、回滚和清理。只有实测向量负载是主要瓶颈且 ES 词法质量有优势时考虑 |
| Milvus 同时承担 BM25 和稠密向量 | 中等，词法等价要求高时偏大 | 替换写入、两路查询、可见性检查、删除与运维；需重新建立稀疏索引及稠密向量索引，复测中文、标识符和跨仓相关性。完全下线 ES 时优先验证此路径 |
| 先将 ES DSL、Bulk、refresh 和索引名散布在各服务，再做迁移 | 大 | 需要额外拆出引擎依赖，改造任务、查询和恢复链路。首版通过统一契约避免这一成本 |

两种切换路径均保留统一 API、MCP、Web、Git 检出、AST 分块、Neo4j、授权、增量摘要、PG 清单发布、Python 节点级 RRF 和核心模型调用。ES 专项参数及第 6、7 节中的 ES 请求格式只适用于 ES 实现。

### 9.2 首版预留的最小边界

| 位置 | 共享契约 | 引擎专属实现 |
|---|---|---|
| Node 检索索引器 | `writeBatch(target, part, chunks)`、`readVectors(target, keys)`、`verifyVisible(target, part, expected)` | ES Bulk、向量取回、搜索可见性校验；Milvus 批量写入、标量查询、读一致性校验。返回已确认、可重试和永久失败集合，无法确认的批次不得封存 |
| Python 检索 API | `lexical(scope, terms, k)`、`dense(scope, vector, k)` | 两路分别将相同授权范围编译成 ES 过滤条件或 Milvus 表达式。统一返回 chunk_id、node_uid、part_id、命中位置和路内名次，不跨引擎比较原始分数 |
| 维护与 GC | `ensureSchema(target, profile)`、`deletePart(target, partId)`、`auditPart(target, partId)` | 模板或集合初始化、索引就绪、物理删除及对账。释放旧数据前检查所有有效读写引用 |

- 存储配置按 profile 固化。完整迁移使用新的 profile，允许同一模型绑定不同存储。每个 target 保存 provider、物理名称、schema_version、路由策略和密钥引用，凭证不入业务记录。每个 part 有明确的物理归属。双引擎分工时一个清单必须列出两个必需目标，全部验证通过才能发布；影子迁移则使用两份独立清单，不能让影子故障阻塞主路径。
- 统一 `ChunkRecord` 保存原始 UID、位置、标准化检索文本、结构化字段、输入指纹和可选稠密向量。以引擎无关的 chunk_key 和 vector_key 做对照，物理 ID 按 target 和 part 另行生成。逻辑桶使用标量 part_id，不按每个桶创建 Milvus collection 或物理 partition。
- 配置切换同时改变 profile 和 generation，缓存不能跨存储复用。请求只接受业务查询及过滤参数，所有物理名称、表达式和搜索参数留在服务端。Node 与 Python 共用一组协议样例和黑盒测试，无需增加网关或数据库代理服务。

### 9.3 Milvus 的适配重点

1. **全文索引。** 将批准入库的检索文本存到开启 analyzer 的字符串字段，借助 BM25 Function 生成稀疏向量，另存模型生成的稠密向量。不得以为 ES 倒排索引可以直接导入。首轮比较“合并检索文本”和“名称、签名、正文分路召回”两种策略，保留精确标识符匹配。ES 多字段权重、分词、关键词子串及排序需要独立验证。见 [Milvus 全文检索](https://milvus.io/docs/full-text-search.md)。
2. **混合召回。** 优先使用独立的词法、稠密两路结果，再由 Python 依原规则按节点折叠、融合和解释。也可验证 [Milvus 多向量混合搜索](https://milvus.io/docs/multi-vector-search.md)，避免引擎内和应用层重复融合。两路都强制附加 kb_id、允许图集合、profile、part_id 和业务过滤，测大清单、极低选择率、其他租户强匹配和冷启动。见 [Milvus 过滤搜索](https://milvus.io/docs/filtered-search.md)。
3. **写入与可见性。** 对同一候选 part 使用确定主键和可重放写入，禁止触碰已发布 part。依据目标 SDK 验证 [Milvus Upsert](https://milvus.io/docs/upsert-entities.md) 与自动生成稀疏字段的组合。Milvus 默认采用有界陈旧一致性。初版对发布校验和读取新清单的在线查询都显式使用 Strong，不能只在写入进程验证一次就假设其他读副本已同步。压测确认可见性与延迟后再考虑优化。见 [Milvus 一致性级别](https://milvus.io/docs/consistency.md)。
4. **数据可恢复性。** 只有模型、输入指纹、维度、归一化和隔离域一致且能可靠取回原向量时，才免去模型重算。向量仍需重新写入并建索引。若 ES 没有保留足够的文本或字段，从同一 Git commit 和对应图谱重建；无法恢复的版本列为迁移阻塞项。不能从当前分支替换历史输入。

### 9.4 切换和回退步骤

1. 固定 Milvus 服务端及 Node、Python SDK 版本。用同一批业务查询和代码块跑单库验证，覆盖长 UID、同名方法、中文、符号精确命中、删除及跨租户过滤。先验明检索质量，再核算生产资源和工期。
2. 为试点知识库建影子 profile，记录回填起点。新提交从同一 PG 图发布事务生成两份内部目标任务，旧数据按精确提交回填并追平近期变化。每次外部请求仍仅一个 jobId，影子任务不改变当前服务的整体成功标准。
3. 对比每个活动 revision 的有效 chunk_key 集合、数量与摘要，要求无丢失、重复或越权。影子流量不回传客户端。按第 8.3 节对比两路及融合后的 Recall@10、MRR、Top1、P95/P99、写入吞吐、模型复用率、磁盘和内存。记录大 part_id 列表和增量删除的额外成本。
4. 追平活动版本后按知识库在 PG 单事务切读 profile 并递增 generation。回退窗口内继续更新 ES，若质量或延迟不达标，仅在旧目标具备同 revision 时切回；否则按现行规则降级。确认备份和恢复演练通过，再停止旧目标写入并按引用清理。

**估算工期前先量化数据成本。** 迁移下限取读取与转换、必要的向量重算、目标写入与建索引三项中最慢的吞吐阶段，另留增量追赶、核验和双存储资源。以 1000 万块、实测有效迁移速度假设为 500 块/秒计算，单次搬运约 5.56 小时，未含验证和切流。持续有新写入时必须用扣除新写入后的净吞吐量计算追平时间。
