# 企业版混合检索修复与验收方案

评审基线为 `main@91fdbd2f`。本文针对[原方案](hybrid-search-design.md)第 2、4、5、6、8 节和当前实现的差距，列出拟合并的改动及放行条件。保留评审时的问题与验收计划，入口和引用路径已按[现行服务命名](service-naming.md)更新。

**建议先在一个测试知识库上跑通全量检索。** 一次提交受管 Git 索引任务后，服务自动构图、构建检索索引、校验并发布。用户能从 Web 或 MCP 搜到方法，再用返回的 `graphId + revision + uid` 打开同版上下文和影响分析。第一轮用 `metadata` 验证流程，用单独启用的 `code` 样本验证正文召回。两轮都通过后再启用增量复用。

## 1. 为什么要调整修复顺序

在当前版本上做了以下小范围复现。它们应转为合并前的回归测试。

| 现象 | 复现条件与结果 | 影响 |
|---|---|---|
| PostgreSQL 写不回终态 | 在临时 PostgreSQL 14 库执行 `schema.sql`，通过 `ensureSearchIndexJob → claim → complete('succeeded')` 触发 `42804`。`next_run` 是 bigint，CASE 表达式推断为 text。另一次 `runSearchIndexOnce` 返回失败，数据库仍为 `running` | 发布事务回滚，失败回写也会失败。SQLite 用例覆盖不到这个错误 |
| 同库不同图共享错误分区 | SQLite 内存库、替代推理及写入器。A、B 两图使用不同来源、不同原始 UID，相同路径和输入。B 返回 `reused=true`，分区内的文档仍属于 A。单独向 Python `_fuse` 传入范围 B 与命中 A，得到 A 和空 revision | 单图查询可能返回另一张图的结果。[复用逻辑](../../services/indexer/enterprise/src/search-index-builder.js)和[查询过滤](../../services/api/search.py)都要修 |
| 空输入误报成功 | 同一组替代依赖下，为有版本记录、无图页的图运行检索，得到 `succeeded` 和 0 个文档 | 缺页与合法空图无法区分。部署使用 Neo4j，[写入端](../../services/indexer/enterprise/src/catalog.js#L92)把页存入 Neo4j，[读取端](../../services/indexer/enterprise/src/search-index-builder.js)只查 SQL |
| 默认分块失败 | 使用真实 Git 测试生成的 `exampleFunction` 节点，按 `defaultPipeline` 传入仅含 `modelId` 的配置，触发 `Embedding input budget must be a safe integer of at least 2` | 当前单测替换了分块和推理，默认路径仍会失败 |

[索引镜像](../../services/indexer/Dockerfile)默认启动 `graph-indexer.js`，该进程只消费图任务。`runSearchIndexOnce` 目前由测试调用。**在第 2 节 A、B、C 通过前，检索索引器只在隔离测试环境运行。** 已有测试分区按旧格式处理，禁止直接纳入新清单。

## 2. 按合并顺序实施

| 批次 | 主要交付 | 合并验收 |
|---|---|---|
| A · P0 | PG 终态、重试、租约与任务绑定 | 两个进程并发领取，成功、失败、失租和取消均能从数据库读到正确状态 |
| B · P0 | 固定版本图页、真实 UID 和默认分块 | 相同 Git 提交在 SQL 与 Neo4j 上得到一致的节点身份和行号 |
| C · P0 | 全量候选、校验、原子发布和查询隔离 | 两图同路径、并发切版、部分失败均无错误命中 |
| D · P0 | 常驻执行器、初始化、维护和知识库开关 | 一次外部请求可自动得到可查询版本，进程崩溃后可恢复 |
| E · P1 | 任务契约、正文模式、Web、MCP 和词法质量 | 搜索结果可在同一版本打开上下文和影响，准确显示降级、缺图和进度 |
| F · P1 | 向量复用、分桶复用、存量回填与灰度 | 增量结果与全量基准一致，模型调用量和 ES 改写量可量化 |

A 与 B 可并行。C 依赖两者，D 的部署模板可提前准备。完成 D 后开放内部验证，完成 E 后做业务试点，完成 F 后按知识库扩量。

### A. 让任务终态可信

改动集中在 [search-index-versions.js](../../services/indexer/enterprise/src/search-index-versions.js)、[search-index-builder.js](../../services/indexer/enterprise/src/search-index-builder.js)、[jobs.py](../../services/api/jobs.py) 和 [schema.sql](../../services/db-migrate/schema.sql)。

1. 把 `complete` 中两个独立的时间占位符合并为一个显式 bigint 参数，例如 `next_run=CASE WHEN cancel_requested=0 AND ?='failed' THEN CAST(? AS BIGINT) ELSE NULL END`，同步调整绑定顺序。成功、取消和永久失败传空值。回写失败记录脱敏错误和任务 ID，检查持有者及已提交结果后再决定恢复方式。
2. 规定 `failed + next_run IS NULL` 为终态。领取条件只允许 `queued` 或已到期的非空 `next_run`，同时检查配置、来源、活动版本与取消位。临时错误按数据库时间计算下次尝试，首轮建议总计 3 次，退避 30 秒、120 秒。等待自动重试期间对外仍为进行中，`complete` 与 `reconcileSearch` 都只为终态写 `outcome`。手动重试重置取消位、尝试次数和失效检查点，保留原请求结果。
3. 保留图发布和同提交跳过时的事务内入队。启用时仅为当前受管来源建任务。解绑、删图、关闭检索和换来源时，在同一事务撤销相关工作、将当前检索指针（head）标为失效、递增版本计数（generation），覆盖等待重试的任务。手工 PUT 图按原方案标识 `unsupported_source`，从旧受管图切换时同步撤回检索可见性。
4. 父进程独立续租，沿用 90 秒租约，首轮每 15 秒续一次。续租只更新租约，子进程按 owner 条件更新进度，避免相互覆盖。失租或取消即中止推理和写入，发布事务再次校验。PG 提交回执丢失时按 job、attempt 和 manifest 查证，已提交成功的任务保持成功。

**局部验证。** 在临时 PostgreSQL 14 库中，仅在测试进程里替换上述 SQL 和参数绑定。成功、永久失败、延迟重试、取消与失败同时发生四种情况均正确写入状态和下次执行时间，并释放了 owner 与租约。该验证只覆盖单条任务更新。

**回归用例**涵盖成功、永久失败、限次重试、无存储版本、取消后重试、过期旧进程迟到提交，以及进程返回值与 PG 实际状态一致。使用 PostgreSQL 16 运行 Node 队列和发布测试，保留 SQLite 快速测试。

### B. 从同一版图生成可定位的文档

- **固定数据源。** 领取时锁定 `kb_id、graph_id、source_id、revision、storage_id、commit_sha、profile_id`，读取 `cimigraph_versions.backend` 和图元数据的 `pages、stats、lineBase`。Neo4j 复用 [neo4j.page](../../services/indexer/enterprise/src/neo4j.js#L51)，SQL 按页号有界读取。SQL 的 [deltaWriter](../../services/indexer/enterprise/src/delta.js#L70) 可原地更新同一 storage，必须在一致读快照内核对 revision 并把所需节点写入限额临时文件，结束读事务后再推理。大图可改用每批同时校验 revision 的查询，遇到变化立即废弃整次候选。
- **核对完整性。** 逐页核对页号、JSON 结构、节点总数和显式排除计数。缺页、坏页、版本变化、超预算分别报错。仅当图本身为空或所有节点均有可解释的排除原因时允许零文档发布。缺少可信元数据的旧图进入受控重建。
- **统一身份和行号。** 保留原始 `data.id`，复用 [projection.js](../../services/indexer/enterprise/src/projection.js#L29) 的 `key(id)`、`testFile` 和行号转换。将共同的节点转换提成一个函数，按 `lineBase` 统一输出一基行号，分块位置限制在节点范围内。路径保留 Git 大小写，测试 `A.ts` 和 `a.ts` 并存、重载、首行函数、文件改名和只改行号。
- **补齐推理配置。** 基于 [DEFAULT_EMBEDDING_CONFIG](../../services/indexer/cimigraph/src/core/retrieval/types.ts#L253) 合并模型和显式配置，启动时检查输入预算、分块大小、重叠和维度。Node 和 Python 共用协议样例，校验服务身份、固定模型版本、维度、文档及查询模板、认证方式、响应数量和向量有效性。相同维度的不同模型必须识别为不同配置。本地用合并后的默认配置分别处理空正文和带正文的单行函数，均成功产出一个输入块。
- **分开验证元数据和正文。** [图导出](../../services/indexer/cimigraph/src/engine/analyze-graph.ts#L49)会移除正文。`metadata` 只使用允许的名称、类型、路径和结构信息，直接构造可分词的输入。`code` 的精确检出和过滤见 E。两种模式使用不同 profile。

**验收**用测试仓库的真实解析输出和编译后的 retrieval 模块，至少一次完整执行默认分块。用结果中的 UID 调用 `context`、`impact`，核对图 ID、版本、文件和方法范围。再删除一个预期页，确认发布失败且没有新 head。

### C. 先用全量构建验证隔离和发布

**写入前登记候选。** 在 [search-index-builder.js](../../services/indexer/enterprise/src/search-index-builder.js) 暂停旧的 `priorParts` 复用和 `writtenParts` 跳过。每次尝试生成新 manifest 和全局唯一的 part ID，在 PG 登记图、来源、模型配置、物理索引、尝试标识及预期文档摘要后才写 ES。只允许同一尝试向自己的候选分区幂等重发。失租后的新尝试分配新 ID，已发布分区禁止覆盖。

**逐项确认。** [es-writer.js](../../services/indexer/enterprise/src/es-writer.js#L161) 校验 Bulk 响应条数、每项操作、ID 和状态。缺项、重复、响应截断均为未确认。对可重试项限次补写。批量刷新后检查分片成功、实际数量严格等于预期、文档 ID 集合摘要一致、归属正确及必需向量齐全。独立保存实测 `verified_chunks`，禁止用预期值代填。已存在索引也要验证 mapping、分析器和向量维度。

**短事务切换。** 统一 Node 和 Python 的加锁顺序。先取得图锁，再核对配置和来源，锁任务、head 和按 ID 排序的分区。检查租约、取消位、活动 revision、storage、commit、预期旧 head（包括首次为空）及候选校验记录。事务内发布清单、切换 head、递增 generation、完成任务和关联请求、退休旧清单。长时间外部调用放在事务外。R2 发布后等待检索期间，R1 从当前查询退出。R3 抢先发布时，R2 只能结束为 `superseded`。

**读取时双重核对。** [search.py](../../services/api/search.py) 在短一致读事务内取得可见范围，逐一校验图、来源、profile、manifest、part 的归属和状态。构造 `part_id → 图、来源、revision、物理目标` 的映射。词法和 kNN 都在候选生成前按同一授权范围过滤，按物理目标分组，显式限制图、来源、profile、分区和测试文件。取回归属字段逐条比对后才融合。遇到错误归属拒绝该查询并触发对账，禁止返回空 revision。响应前复核权限、generation 和涉及的版本，范围变化时在预算内重读一次，固定快照冲突返回 409。

**验收**时构造同库 A、B 两仓和另一知识库，路径、名称、文本完全相同。分别查询 A、B 和两图合集，在两条召回路径注入高分旧版、其他图和未发布候选。要求单图只返回本图，合集能区分两个 UID。另测发布过程中解绑、删后重建同 ID、坏 Bulk 响应和查询中途切版。

### D. 接通常驻进程与回收

复用 [索引镜像](../../services/indexer/Dockerfile) 和 [deployment.yaml](../../deployment.yaml)，增加以下运行入口。现有图任务仍由 `graph-indexer.js` 处理。

| 拟新增入口 | 工作内容 | 验收方式 |
|---|---|---|
| `node src/search-indexer.js` | 循环领取任务，父进程续租并管理子进程，支持 `--once`。拆分领取和执行逻辑，避免父子各领一次 | 两个副本争抢同一任务，杀掉持有者，租约到期后只发布一次 |
| `node src/search-index-admin.js` | 受限部署 Job 校验配置、创建版本化 ES 模板及索引，按知识库启停、检查和分批回填。复用 `setSearchEnabled`，启用前检查目标就绪 | 空库初始化执行两次，重复启用同一配置无重复构建。停用立即撤回可见性 |
| `node src/search-index-gc.js` | 独立执行对账、无引用分区删除、孤儿复查和过期记录清理，替代图谱索引器内按小时触发的检索维护 | 图队列持续繁忙时仍有回收进展。重复执行和中途重启均可恢复 |

在 [search-index-versions.js](../../services/indexer/enterprise/src/search-index-versions.js) 中复用现有宽限期和引用检查。GC 在短事务中锁定到期分区，复核清单、在建引用和租约，标为 `deleting` 后拒绝新引用。事务外按登记的物理目标调用 `deletePart`，检查冲突、失败项和残留数，确认清零后标记 `deleted`。失败时保留线索重试。暂停 GC 的回滚窗口内保留历史目标。

部署清单已有 ES 8.18.1，示例关闭了 ES 认证，API 的模型配置默认注释，检索索引器使用示例地址。试点前配置内网模型、读写身份、建索引和删除身份、网络访问范围、临时盘上限与资源配额。API 和检索索引器读取同一版模型配置。生产部署由初始化 Job 管理 mapping，`search-indexer` 校验目标。检索依赖异常时单独报告检索不可用，图任务可继续处理。

### E. 交付可验证的用户流程

**任务状态。** [jobs.py](../../services/api/jobs.py) 与 [common.py](../../services/api/common.py) 共用状态计算。GET、列表、取消、重试和 SSE 采用相同视图。外部任务按 `jobId` 绑定的 required 链接和历史 outcome 聚合，图详情按当前图及 profile 查活动 head。区分“该次请求曾成功”和“当前仍可查”。

| 条件 | `overallStatus` | 对外行为 |
|---|---|---|
| 未启用检索 | 沿用图任务状态 | `search.status=disabled` |
| 图仍排队、运行或已失败、取消 | 沿用图任务状态 | 图失败时不等待检索 |
| 图成功或跳过，必需检索待建、执行中或等待重试 | `running` | `search.ready=false`，提供阶段、进度与等待原因 |
| 同版必需检索已验证发布 | `succeeded` | 记录终态，当前可见性由 `search.ready` 指示 |
| 检索最终失败、请求取消、未完成即被新版替代 | `failed`、`cancelled`、`superseded` | 返回脱敏原因，保留可用图 |

默认 SSE 按图终态结束，`?scope=overall` 按整体终态结束。仅检索失败时，沿用 retry 路由及 `retry_of` 幂等关系，为同版检索创建新外部请求关联，跳过重复构图。取消只解除本请求的等待，确认无其他请求或发布需求再终止共享构建。切换 profile 后历史结果保持可追溯。

**正文和词法。** 对明确启用 `code` 的知识库，复用受管来源校验和临时盘清理，按任务 SHA 检出并比对 HEAD。无法复现则返回 `commit_unavailable`。只读图节点对应的受控路径，按原方案过滤机密、排除目录、二进制和超限内容，再生成分块、词项和向量。正文默认不回传。把现有 keyword 数组加 terms 查询升级为版本化 text 字段、固定预分词和 BM25 查询，保留精确名称字段。Node 与 Python 共用中英文、驼峰、下划线和数字边界样例。

**查询和界面。** 同步更新 [OpenAPI](openapi.yaml#L291)、[MCP](../../mcp-adapter/src/api.js#L108)、[Web 客户端](../../services/web/src/services/knowledge-base-client.ts#L299) 和 [图浏览器](../../services/web/src/components/KnowledgeGraphExplorer.tsx#L306)。补齐 `snapshot`、单图 `revision` 和可选 `expand`。展开只对少量候选做同版一跳批量查询。Web 增加代码搜索入口，明确显示实际模式、覆盖范围、未就绪原因和结果位置。点击命中按图版本和原始 UID 打开，409 提示刷新。符号搜索继续支持原有分页，混合检索采用 Top K。

- 图部分就绪且 `allowPartial=true` 时返回 `partial=true` 和缺失图。全部未就绪或要求完整结果时返回 503 和 `Retry-After`。
- 沿用现有模型故障行为，混合模式可降级为词法并标明原因，纯语义失败返回 503。ES 单路超时或分片失败按 `allowPartial` 处理，`effectiveMode` 反映实际成功的路径。无可用路径返回 503。
- 只有正常检索无命中时显示空结果。服务不可用时提供明确的符号搜索入口。将连接中断、超时和无效响应转成受控错误，过期连接及时关闭。

### F. 恢复增量并验证回收

1. 将 [projectGraph](../../services/indexer/enterprise/src/search-index-builder.js) 拆成计算输入、决定复用、补算缺失向量、写入校验四步。按桶流式处理，限制内存和临时盘。按知识库、图、来源、profile 和目标查先前已验证清单，禁止跨图挑选最近一条 head。
2. 分桶摘要包含真实 UID、大小写敏感路径、行号、类型、测试标志、文档字段及检索输入摘要。复用前加构建引用并复核分区状态。向量键按模型空间、模板及实际推理输入生成，复用限定在许可范围。用旧文档 ID 批量读取并核对 `vector_key`，缺失或不匹配才推理。
3. 对照全量构建比较有效文档集合、位置、过滤属性和输入摘要。仅行号变化且模型输入相同时更新文档，新增推理为零。删除文件后命中为零。模型升级用新 profile 和物理索引，影子构建独立记录，完成校验后事务切换。
4. 对存量受管图按游标回填，固定 revision，前台提交优先。按库限制并发、排队和推理预算。记录提交到图可用及检索可用的两段延迟、模型输入数、复用数、ES 改写字节、最老任务等待时间、失租、降级原因和 GC 积压。

## 3. 迁移、试点与回退

1. **兼容迁移。** 从 A 批次开始在当前 v8 上新增幂等迁移，给候选清单或关联表补齐来源、storage、尝试归属与校验摘要，给分区补齐候选归属和删除租约，为待重试及待清理记录补索引。同步调整两套 SQLite 测试中的 v8 初始化逻辑。先在空库和带旧数据的库各重复迁移两次。无法证明归属的旧分区隔离后重建，保留旧清理记录。
2. **端到端验收。** 在隔离环境使用 PostgreSQL 16、Neo4j 5.26、ES 8.18.1、真实内网模型、两个 `search-indexer` 副本和一个 `search-index-gc` 副本。通过正式 API 提交测试仓库，不预填检索表。覆盖首次提交、同提交跳过、改代码、只改行号、重命名和删除、解绑重绑、查询中切版、模型中断和 索引进程被终止。留存每次的 jobId、revision、状态序列、搜索结果与同版图查询对照。
3. **放量。** 先做单库影子比对，再按 1 个知识库、5%、20%、100% 放量。沿用[原方案第 8.3 节](hybrid-search-design.md#83-质量并发和故障门槛)的试验目标，使用至少 200 条业务问题评估召回，完成 24 小时混合负载和故障演练。任何跨图、跨版本、未发布结果或错误定位都阻止放量。
4. **回退。** 发现错误命中先关涉事库检索并递增 generation，停止新投递和在途发布，保留图查询。暂停相关目标的物理删除。仅当旧 profile 对当前 revision 已验证可用时，才在 PG 事务内切回并复核查询。否则保留符号搜索，按固定提交重建。若发生权限收紧，优先执行规定的数据清理。

**完成判据**为一次外部索引请求在真实部署中自动走完构图、检索发布和查询，HTTP、MCP、Web 返回可追溯到同一版图的结果。自动重试、取消、切版、回退和分区回收均有可重复的验证记录。
