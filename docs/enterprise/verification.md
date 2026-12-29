# cimigraph 验证记录

## 2026-12-29 大图和解析器改造验证

基线为 `46bdc579`，测试主机为 macOS arm64、Node 24.14.1、PostgreSQL 14.17。使用隔离的本地数据库和临时索引目录。未在真实 Kubernetes 集群部署，也未改动已有服务的数据。

| 检查 | 结果 |
|---|---|
| 核心和 Web 构建、测试类型检查 | 通过。Vite 仍提示部分前端资源块偏大 |
| 范围解析、R、诊断、语法解析及影响分析回归 | 342 个测试文件，9,122 项通过。仅为相关测试集 |
| 语言契约 | 对比原接口与八组协议，145 个成员签名一致。19 种语言的小型样例均识别 checkout 调用 price，提取失败为零 |
| 语义补偿 | Java、Python 和 C# 样例各 2 次方法归属补偿，其他样例未发现补偿。禁止在没有更大范围数据的情况下删除此步骤 |
| SQLite 和 PostgreSQL 合同测试 | 37 项连续三轮通过。扩展到 34 张消费方图谱后再跑 37 项全部通过 |
| 新旧库兼容 | 从 46bdc579 导出旧版 enterprise/src，在两种数据库建立真实图谱和跨仓契约。两次执行迁移后，影响结果与旧版逐字段相同。新发布成功，旧契约被标记过期 |
| 真实 Git、索引 Worker 和原生查询 | 3 项端到端测试通过 |
| 三个 API 进程共用 PostgreSQL | 提交报告后停止提交进程，其余副本完成任务，重新启动的进程读到相同报告 |
| 浏览器 | Chrome 无头模式、打包 Web、反向代理、真实 API 和 SQLite，先取消再提交，验证 2,507 个直接调用方、前后翻页和返回搜索 |
| K8S | 3 项离线 Kustomize、资源结构及索引卷配置验证通过 |

### 复现命令

在安装好依赖的仓库根目录执行。TEST_DATABASE_URL 与 DATABASE_URL 需指向同一个空白测试数据库。测试会更改限额、建立临时 schema、清理测试记录及已退役的物理版本。不要使用生产连接。

```sh
npm run build:web --prefix cimigraph
npm run typecheck:tests --prefix cimigraph
node cimigraph/tools/contracts/check.mjs
npm test --prefix cimigraph -- --maxWorkers=4 test/unit/scope-resolution/ test/unit/r- \
  test/unit/index-health.test.ts test/unit/doctor-format.test.ts \
  test/integration/resolver-coverage.test.ts test/integration/tree-sitter-languages.test.ts \
  test/integration/class-impact-all-languages.test.ts test/integration/caller-identity-regression.test.ts
export CIMIGRAPH_DRIVER=postgres TEST_DATABASE_URL="$DATABASE_URL"
npm test --prefix enterprise
npm run test:e2e --prefix enterprise
npm run test:replicas --prefix enterprise
npm run test:k8s --prefix enterprise
node --test enterprise/test/impact-browser.js
node enterprise/bench-publication.js 100000
node enterprise/bench-publication.js 1000000
```

### 发现与修复

1. 并行迁移与发布同时运行时 PostgreSQL 报出 40P01。重复执行 CREATE INDEX IF NOT EXISTS 仍获取表锁。迁移事务现在检查结构版本，已完成时跳过重复建索引。
2. 跨仓库样例的第二层结果超过一页。测试改为沿 nextCursor 读到目标，避免只验证第一页。含 530 条重复边、环路和多条路径的场景最终返回 2,507 个直接依赖和 1 个间接依赖。34 张消费方图谱的结果为 34 个直接依赖、34 个间接依赖。
3. PostgreSQL EXPLAIN 显示版本键排序规则不匹配会引起并行全表扫描。将 storage_id 与节点、边表的物理键排序规则对齐后，执行计划选择复合主键索引。增加 pg_attribute 一致性检查。

### 发布性能

[基准程序](../../enterprise/bench-publication.js) 生成 N 个函数和 N−1 条 CALLS 的线性图。创建图后修改所有名称并重新发布，期间循环按 UID 从首节点向上查询三层，每轮校验节点数与版本一致性，查询间隔约 15 毫秒。随后只修改一个节点名，再次发布。记录服务函数到本地 PostgreSQL 的耗时，不包含网络网关、HTTP、Git 拉取和解析器。原始数据见[发布测试数据](publication-benchmarks.jsonl)。

| 版本键 | 节点 | 初次发布 ms | 全图更新 ms | 单点更新 ms | 查询样本 | 重建期间查询 P95 ms |
|---|---:|---:|---:|---:|---:|---:|
| 修正前 | 100,000 | 3,805 | 4,308 | 192 | 76 | 50.154 |
| 修正前 | 100,000 | 3,940 | 4,746 | 197 | 62 | 69.280 |
| 修正前 | 1,000,000 | 59,352 | 84,721 | 1,808 | 205 | 510.998 |
| 修正后 | 100,000 | 4,075 | 4,482 | 215 | 246 | 4.334 |
| 修正后 | 100,000 | 4,054 | 4,054 | 206 | 225 | 3.942 |
| 修正后 | 1,000,000 | 73,414 | 90,466 | 1,763 | 4,453 | 11.576 |

修正前后均已启用本轮版本化逻辑。这组对照只评估排序规则修正和不同写入量。百万节点查询 P95 下降约 44 倍，同规模初次发布和全量更新时间增加。两轮百万级数据各测一次，机器同时运行了其他测试，查询采样次数也不同。不能把单点更新与全量更新的时间差作为同负载加速比。未测试千万级数据、生产流量或全链路 100 倍提升。

## 之前的验证记录


2026-12-28，macOS arm64，32 GiB，Node.js 24.14.1，npm 11.11.0，PostgreSQL 14.17。使用本机隔离的 PostgreSQL 测试库、临时 SQLite、Docker Linux arm64。测试结果只覆盖下面记录的场景。

## 结论

- 一个知识库可绑定多张图，API 可独立扩缩容。已验证三个独立进程通过共享 PostgreSQL 读写，并在读取中重启其中一个。
- 10 万条图谱元数据下，按知识库查询列表的 p50 和 p95 两轮都达到 100 倍。小规模列表、全量构图、增量分析、检索和全图传输没有获得同等结论。
- 本地保留 CLI、Web、解析器、全文、向量、跨仓库分析和可选 MCP。企业 API 提供知识库目录和拓扑，不能代替全部本地工具。尚未完成全部语言、操作系统、编辑器和真实业务仓库的功能等价验收。
- 当前环境没有配置可用的 kubectl 集群上下文。已验证清单渲染、资源模型、镜像和进程级行为。集群准入、存储挂载、节点故障、数据库主备切换、TLS 和真实网络负载仍需在目标环境验证。

## 验证过程

| 阶段 | 操作和观察 | 处理及复测 |
|---|---|---|
| 源码 | 固定上游 `c69cae3f094c722d86dcc8f3edf67ea28bd4f788`，克隆中断后改用该提交的归档和 Git 文件树校核 | 导入分析引擎、原生语法包、共享库、Web、插件、基准和相关测试。旧项目的部署与发布工作流仅作为测试资料存放，不在本仓库自动运行 |
| 产品与构建 | 检查 CLI 命令、配置、目录、前端和插件入口。早期缺少部分原生语法包 | 补齐依赖并重新执行 postinstall。CLI 和 Web 重复构建通过，CLI 源码及测试的 TypeScript 检查通过。前端有分块大小等构建提示 |
| Web 与本地代理 | 前端两次均 57 个文件、624 项通过。本地代理首轮 1 项启动超时 | 代理重跑 63/63 通过 |
| 核心首轮 | 补齐依赖期间运行 `test/unit`，共 1,376 个文件，1,347 通过、29 失败。39,076 项通过、167 失败、62 跳过，另有 1 个未处理异常 | 查到跨仓库参数名与钩子环境变量不同步、缺少上游测试资料、测试中途解析器版本发生变化、macOS 缺少 GNU 命令等。对齐接口，补齐测试资料，重新准备原生依赖。保留历史语料 ID，按新路径和内容复核并更新受影响的样本指纹 |
| 核心复测 | 两个增量写入测试文件中原失败的 3 项单独重跑通过。其余 27 个文件一轮复测 1,261 项通过、5 失败、19 跳过 | 受影响模块与跨仓库回归共 127 个文件，3,544 项通过、49 跳过。钩子和包管理器探测串行复跑 314 项通过、4 跳过。使用临时目录中的 GNU coreutils 后工作流测试 38 项通过。各轮有重叠，不能相加，也没有把跳过项计为通过 |
| 引擎集成 | API 查询、影响分析、FTS 生命周期、图谱流式往返和嵌入向量存储 | 5 个文件，108 项通过。单独加载本地打包的 FTS 和 vector 二进制均成功。部分测试显式禁止安装扩展，覆盖降级路径，未调用外部模型 |
| 企业 API | SQLite 和 PostgreSQL 同一契约，两个 HTTP 实例共享数据库，反复测试并发创建、条件更新、游标、访问隔离、删除、导出中断和回滚 | 最新一轮 11 项通过、0 跳过。新增声明计数不符的测试，写入第二页后回滚，原版本和尾页仍可读。OpenAPI 3.0.3 用 Swagger Parser 校验通过 |
| Git 端到端 | 临时真实 Git 仓库中将 charge 改为 refund，先后提交并两次索引，查询图谱及第一页 | PostgreSQL 和 SQLite 均通过。核对提交号、版本变化、符号、CALLS 边及记录总数 |
| 三副本 | 临时生成 3,200 个节点和 3,199 条边的图，写入一个进程，从另两个进程查询，中途发 SIGTERM 并重启 | 13 页记录数与元数据一致，重复运行通过。大图也完成独立复测，见下文 |
| 部署 | Docker Hub 连接超时，换官方 ECR 镜像源。早期 CLI 镜像缺少部分语法包，补齐后重建 | API 和 CLI 镜像在只读根文件系统、非 root、无网络、移除全部 capabilities 的环境中验证。Kustomize 渲染、Deployment、Service、PDB、Job 模型和探针与选择器检查通过 |

### 失败项收敛与远端验收

针对首轮失败的 29 个文件做联合复测。第一轮联合运行通过 28 个文件，剩余 2 项都是 macOS 编辑器钩子测试。对 15 个新建的无副作用脚本逐个测量，首次启动 173 至 773 毫秒，第二次约 4 至 5 毫秒。部分首次启动超过了 ps 探测的 500 毫秒限制。只在 macOS 预热无副作用的即时响应测试脚本，保留生产探测时限、带标记的脚本以及延时和信号测试。

修复后钩子与命令解析复跑通过 314 项，跳过 4 项。单独再跑 6 项关键场景全部通过。随后使用 [复测清单](regression-files.txt) 运行 27 个完整文件以及另外两个文件中首轮失败的 3 个增量用例。合计 **29 个文件均通过，1,271 项通过、80 项跳过或未选中，0 项失败**，耗时 139.28 秒。没有在最终版本重新执行全部 39,305 项。

从 GitHub 重新检出提交 `b6168be78cc88ebb8730163d65088b063e3dd754` 的 enterprise、deploy 和 docs/enterprise，在独立目录按锁文件离线安装依赖，重新运行企业 API 契约 11 项、Kubernetes 清单验证 1 项、三进程重启测试 1 项。13 项均通过，0 项跳过。检出目录无未提交修改。该次回读验证不涉及生产凭据或集群部署。

### 真实仓库数据

在工作区 HEAD 为 `b3c41e2` 时，使用项目自身代码和 [排除规则](../../.cimigraphignore)，跳过 FTS，最大文件阈值 2,048 KiB。分析器报告用时 62.2 秒，该数字不含 PostgreSQL 发布和 HTTP 下载。共分析 1,857 个文件，生成 68,480 个节点、217,163 条边、2,615 个社区、969 条流程，发布为 572 页。三个 API 进程循环提供数据页，复测在页码 286 处重启一个进程，所有页的节点和边计数与索引一致。

上游引擎报告流程候选、分支和深度达到默认限制，另有 28,746 条边的来源位置未完全验证。代码变更分析也给出部分结果提示。计数一致只验证导出、存储和传输，不能证明静态分析找到了源代码中的全部调用关系。

## 查询性能

[测试脚本](../../enterprise/bench.js) 使用同一个本机 HTTP 路由、鉴权、响应格式和客户端。上游没有原生的知识库列表端点。基线给原有文件注册表补充知识库字段，调用原 readRegistry 读取并过滤，不执行额外 Git 命令。新路径在 PostgreSQL 用 (kb_id, graph_id) 复合索引查询。每 10 张模拟图谱属于一个知识库，每次比较两份响应的全部字段并确认非空。

每档各预热 5 对请求，再交替两种路径的先后顺序，串行执行 40 对，重复两轮。计时从发起 HTTP 请求到解析响应，单位为毫秒，倍数为基线延迟除以新延迟。[原始汇总 JSONL](benchmarks.jsonl) 保留六组数据。

| 轮次 | 图谱总数 | 基线 p50 | 新 p50 | p50 倍数 | 基线 p95 | 新 p95 | p95 倍数 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | 1,000 | 1.410 | 0.656 | 2.15 | 1.920 | 0.861 | 2.23 |
| 2 | 1,000 | 1.381 | 0.655 | 2.11 | 1.882 | 0.959 | 1.96 |
| 1 | 50,000 | 44.310 | 0.677 | 65.45 | 48.189 | 0.903 | 53.37 |
| 2 | 50,000 | 43.402 | 0.715 | 60.70 | 49.739 | 1.097 | 45.34 |
| 1 | 100,000 | 96.719 | 0.676 | 143.08 | 122.362 | 0.957 | 127.86 |
| 2 | 100,000 | 94.515 | 0.744 | 127.04 | 120.122 | 1.083 | 110.92 |

基准只插入目录元数据，没有生成 10 万份完整代码图谱。串行预热请求未模拟业务高并发和跨机网络。上线验收还应以相同仓库、配置、硬件和数据完整度对照构图耗时、每秒请求数、p95/p99、内存、错误率及大图传输时间。

## 复现

从仓库根目录执行。需要 Git、Node.js 24、npm、kubectl、容器运行时，以及可编译原生依赖的工具链。测试库必须独立，脚本会建表和写入临时测试数据。下方命令不包含凭据。部分上游工作流契约测试依赖 Bash、GNU timeout 和 GNU realpath。

```sh
npm ci --ignore-scripts
npm ci --prefix cimigraph-shared
npm ci --prefix cimigraph
npm ci --prefix cimigraph-web
npm ci --prefix enterprise
npm run build --prefix cimigraph
npm run typecheck:tests --prefix cimigraph
(cd cimigraph && ./node_modules/.bin/tsc --noEmit)
npm run build --prefix cimigraph-web
npm test --prefix cimigraph-web -- --maxWorkers=3
node --test docker-server.test.mjs
npm test --prefix cimigraph -- --maxWorkers=3 test/unit
(cd cimigraph && xargs ./node_modules/.bin/vitest run --maxWorkers=3 < ../docs/enterprise/regression-files.txt)
(cd cimigraph && ./node_modules/.bin/vitest run --maxWorkers=2 test/integration/{api-query,api-impact-e2e,fts-extension-e2e,graph-emit-streaming-roundtrip,embedding-vector-store}.test.ts)
```

```sh
: "${TEST_DATABASE_URL:?set isolated PostgreSQL URL}"
export TEST_DATABASE_URL
npm test --prefix enterprise
npm run test:k8s --prefix enterprise
npm run test:e2e --prefix enterprise
env -u TEST_DATABASE_URL npm run test:e2e --prefix enterprise
npm run test:replicas --prefix enterprise
for round in 1 2; do
  for size in 1000 50000 100000; do
    GRAPHS=$size ROUNDS=40 npm run bench --prefix enterprise
  done
done
```

在测试检出目录执行真实仓库测试。会在当前检出目录写入本地索引，并在测试库保留一份图谱供复核。

```sh
export DATABASE_URL="$TEST_DATABASE_URL" CIMIGRAPH_DRIVER=postgres
export CIMIGRAPH_HOME="$(mktemp -d)"
npm run migrate --prefix enterprise
CIMIGRAPH_MAX_FILE_SIZE=2048 npm run index --prefix enterprise -- internal cimigraph "$PWD" --skip-fts
TEST_KB=internal TEST_GRAPH=cimigraph npm run test:replicas --prefix enterprise
```

按 [部署文档](deployment.md) 构建镜像后运行容器检查。

```sh
API_IMAGE="$REGISTRY/api:$TAG" CLI_IMAGE="$REGISTRY/cli:$TAG" sh enterprise/test/containers.sh
```

## 大图浏览验证

2026-12-29，在本机使用上文 68,480 个节点、217,163 条边的项目索引检查轻量图谱。

- Chrome 中文界面按默认阈值跳过全图。进入轻量图谱，检查社区翻页、进入 Storage 社区、搜索 runGroupImpact、查看调用图、翻页、继续追踪、返回和退出。在多次完整操作中均未请求 `/api/graph`。见 [实测截图](light-graph.png)。
- 使用一个独立的 TypeScript 测试仓库生成 5 个节点和 8 条边。Chrome 英文界面默认打开完整图谱，在力导向、顺序和径向布局间切换。再用 `skipGraph=1` 进入轻量图谱，查询 total 的两个调用方 checkout 与 refund，退出后恢复全图。浏览器控制台没有未捕获的页面错误。
- 两次 Web 回归各有 58 个测试文件、629 项通过。新增测试覆盖请求参数、列表翻页、邻居上限、仓库切换、过期响应和重试。另有 53 项源码文件检查、Web 静态服务与图谱流式接口测试通过。前端单独构建及 CLI 内嵌 Web 构建均通过，仍有依赖包体积和动态导入提示。

### 响应体大小

同一索引、同一个本机服务，重复两轮，结果一致。统计未压缩的响应正文，不含 HTTP 头、静态资源或进入项目时的公共请求。

| 读取范围 | 响应字节数 |
|---|---:|
| 完整图谱 285,643 条记录，NDJSON，不带源码正文 | 119,425,838 |
| 轻量图谱的社区首页 | 731 |
| 搜索 runGroupImpact | 376 |
| 调用方首页 | 184 |
| 被调用方首页 | 1,138 |
| 以上四次局部查询合计，调用图当前显示 7 个节点 | 2,429 |

完整图谱与局部浏览返回的数据范围不同。该对照只反映一次具体浏览路径的传输量，不能用于计算浏览器帧率或等量数据处理速度。选择完整图谱仍可能出现长时间布局和内存压力。

安装依赖、构建 Web 并启动本地 CLI 服务后，使用 Node.js 24 在仓库根目录执行 [测量脚本](../../cimigraph-web/scripts/measure-graph-transfer.mjs)。参数依次为已索引仓库、符号名和服务端口。脚本会主动读取一次完整图谱，请在测试环境运行。

```sh
node cimigraph-web/scripts/measure-graph-transfer.mjs cimigraph runGroupImpact 4747
npm test --prefix cimigraph-web -- --maxWorkers=3
```

## 2026-12-29 品牌与构建复核

| 检查 | 过程与结果 |
| --- | --- |
| 仓库和安装包 | 检查 Git 跟踪的文件名和内容、项目自有包元数据、CLI 和 Web 构建目录。解开本地 `npm pack` 产物再查一轮，旧品牌全名、原作者及原镜像命名空间均为零命中。人工检查两张图片，移除包含旧名称的配置截图，保留图谱实测截图。 |
| 代码与测试 | 运行 `npm run build:web --prefix cimigraph`、核心及前端类型检查和 `npm run typecheck:tests --prefix cimigraph`。变更文件格式检查通过。ESLint 报错为零，逐文件与修改前对照，两轮均为 708 个相同的已有告警。 |
| 回归范围 | CLI 首轮 124 个文件，3,692 项通过、8 项跳过。另测版本、语法包和扩展等 5 个文件，26 项通过。前端两轮各 629 项通过。HTTP 代理首轮出现一次启动超时，独立复跑两轮各 63 项通过。 |
| 扩大回归 | CLI 扩至 166 个测试文件，首跑 4,977 项通过、19 项跳过、1 项失败。唯一失败项对 Docker 安装指令做了精确匹配。同步新增的 `--foreground-scripts` 参数后，复跑含失败项的 5 个相关文件，73 项全部通过。合并结果为 4,978 项通过、19 项跳过。另用两个 Go 样例验证快照生成，本机缺少 Go 编译器，未比对编译器输出。 |
| 数据与部署 | 临时 PostgreSQL 的 HTTP 合约等 11 项、端到端索引和三副本滚动重启均通过。另测 SQLite 端到端和 Kubernetes 清单，通过。未连接实际集群。 |
| 镜像 | 初次构建遇到仓库连接超时及原生模块并发构建冲突。改用本机缓存的官方 Node 24 基础镜像，构建时使用主机网络，并在 CLI 构建中顺序执行安装脚本。API、CLI、Web 三个镜像均构建成功。在断网、只读根目录和非 root 条件下，验证同库双图查询、真实代码索引写入和 Web 首页标题。 |
| 本地图谱 | 使用 2,048 KiB 单文件阈值，跳过全文检索，重新分析工作区。生成 68,591 个节点、217,476 条边，按节点名查询旧品牌及原作者为零命中。新目录函数能定位到源码。旧解析缓存首次读取时按未命中处理。流程候选和追踪深度仍受限，变更映射仅作辅助检查。 |

在仓库根目录执行以下命令可复核镜像。仅本地构建，未发布到镜像仓库。

```sh
base=public.ecr.aws/docker/library/node:24-bookworm-slim
docker build -f Dockerfile.enterprise --build-arg NODE_IMAGE="$base" -t cimigraph-api:1.0.0 .
docker build --network=host -f Dockerfile.cli --build-arg NODE_IMAGE="$base" -t cimigraph-cli:1.0.0 .
docker build --network=host -f Dockerfile.web --build-arg NODE_IMAGE="$base" -t cimigraph-web:1.0.0 .
sh enterprise/test/containers.sh
```

## 2026-12-29 企业 HTTP 影响分析

本轮以“修改这个方法会影响哪些代码”为验收问题。先对照原生查询和共享数据库的结果，再验证版本、权限、多副本、浏览器及部署配置。测试在本机完成，未向实际集群发布。

| 验证 | 过程和结果 |
|---|---|
| 方法定位 | 临时 Git 仓库内分别实现 PricingService 和 FreightService 的 calculateDiscount。点击 PricingService 后，关系索引与原生工具返回相同的逐层 UID 集合。第一层 priceOrder 和 testDiscount，第二层 checkout，第三层 submitOrder。没有误选 freightQuote。比较的是该用例的节点和层级，未假设两套分析对所有代码等价 |
| 双后端和版本 | PostgreSQL 和 SQLite 同一套 HTTP 测试，前期 21 项，加入高扇出后两轮各 23 项通过。覆盖跨知识库拒绝、跨图同 UID、环、重复边、条件更新、分页、过期快照、旧数据补建和事务回滚。2,001 条入边时只扩展 2,000 条，partial 和 truncated 都为真 |
| 跨仓路径 | 人工登记 POST /order 契约。上游分析到达另一个图谱，反向 trace 找到 5 跳路径。拒绝不存在的端点、错误版本和未知目标图，原契约保持有效。清空契约后旧分页快照失效。任一端版本失配时不沿失效边继续 |
| 原生引擎 | 首次连续发布触发本机注册表重名，改用快照 UUID 后两次发布通过。扩大端到端测试时遇到一次 ECONNRESET，将测试内阻塞 HTTP 事件循环的索引命令改为异步。SQLite 和 PostgreSQL 各两项端到端测试通过，覆盖全部 15 种工具调用、源码被修改后的快照隔离、拒绝写入和旧版本。无路由样例校验了空列表或未匹配响应，未验证所有框架的实际路由提取 |
| 三副本 | 独立启动三个 HTTP 进程，读取中重启一个进程，并在重启前后对比三个响应。合成链 3,200 个节点、3,199 条边、13 页。真实项目两轮均为 68,592 个节点、217,477 条边、573 页。两组分页计数均匹配，真实方法的直接依赖为 1、间接依赖为 3，partial 为假 |
| 浏览器 | Chrome 加载构建后的 Web，同源转发至真实 SQLite API，搜索、选择同名实现并检查四个依赖，仅请求 symbols/search 和 impact，未取全图。见[实测截图](impact.png)。前端新增分页和过期版本回归，共 59 个测试文件、630 项通过。独立代理测试两轮遇到启动超时，随后完整重跑 63 项通过，启动时序仍存在波动 |
| 部署 | Swagger Parser 校验 OpenAPI 3.0.3 的 18 个路径通过。默认部署和快照部署两项 Kustomize、Job 与资源模型检查通过。API、CLI、Web 镜像重复构建成功，断网、只读根文件系统、非 root 容器通过 API 和索引冒烟测试。对快照目录撤销写权限后，原生 impact 仍能查出 bar 调用 foo。未验证真实 RWX 存储、网关或集群调度 |

### 查询耗时

以本仓库提交 `920a1e85912455a4568c1d7c4b7fd3231c10da7b` 作为被分析的代码，使用本轮企业服务，单文件上限 2,048 KiB，跳过 FTS。命中 runGroupImpact，默认上游关系，深度 3，返回 4 个依赖，正文 2,650 字节。每轮单进程串行预热 10 次，再测量 100 次，逐次对比完整响应。计时从本机发起 HTTP 请求到解析 JSON 结束，含本机 PostgreSQL 查询，不含索引、网关、模型生成或页面渲染。

| 轮次 | P50 | P95 | P99 |
|---|---:|---:|---:|
| 1 | 1.80 ms | 2.50 ms | 3.17 ms |
| 2 | 1.55 ms | 2.01 ms | 2.63 ms |

这是一个已知名称、低扇出方法的本机实测，不能外推到高并发、任意符号、原生引擎或整个项目的百倍加速。构图日志还提示部分属性引用未解析、部分流程追踪受预算限制。查询完整性受原始静态图覆盖范围约束。

在仓库根目录使用隔离的 PostgreSQL 测试库和构建后的 CLI 复测。先设置 DATABASE_URL、TEST_DATABASE_URL 指向同一测试库，SOURCE_DIR 指向上述提交的干净检出目录。使用单独的 CIMIGRAPH_HOME。真实图谱验证使用普通关系索引，不设置 CIMIGRAPH_SNAPSHOT_ROOT。

```sh
export CIMIGRAPH_DRIVER=postgres CIMIGRAPH_MAX_FILE_SIZE=2048
npm run migrate --prefix enterprise
npm test --prefix enterprise
npm run test:e2e --prefix enterprise
npm run test:replicas --prefix enterprise
npm run test:k8s --prefix enterprise
node enterprise/src/index-repository.js review code "$SOURCE_DIR" --skip-fts
TEST_KB=review TEST_GRAPH=code TEST_TARGET=runGroupImpact npm run test:replicas --prefix enterprise
node enterprise/bench-impact.js review code runGroupImpact
npm test --prefix cimigraph-web -- --maxWorkers=3
sh enterprise/test/containers.sh
```

## 2026-12-29 统一索引调度验证

改造步骤为分离图谱绑定与单次任务、接入 HTTP 队列、运行独立 Worker、对接知识库侧触发器、检查部署及失败恢复。接口和配置见[索引接入手册](indexing.md)。

| 检查 | 观察和复测 |
|---|---|
| API 权限和幂等 | 在同一知识库中并发提交相同请求，返回同一个 jobId。参数不同返回 409，非授权库与未经批准的来源返回 403。普通写令牌不能触发索引，普通索引令牌不能改全局配额 |
| 资源限制 | 两个数据库客户端并发领取四次，上限 2 时恰好两个不同图谱运行。降到 1 时没有新任务获准执行。测试排队上限 4，超限返回 429。在独立 Worker 子进程测试中上限为 1，第二张图排队，在第一张完成后发布 |
| 任务失败 | 将测试租约置为过期，确认任务可由新执行者接手，原执行者写入在事务中完整回滚。连续三次租约过期后转为 failed。临时断开本地 Git 镜像产生 fetch_failed，旧图仍可查询 |
| 增量更新 | 首次复制旧快照时引擎拒绝了目录归属不匹配的索引。改为检查相同来源、路径、提交与完整性，并调用引擎 saveMeta 重新登记新副本。真实 TypeScript Git 仓库的调用方从 oldPrice 改为 newPrice，原生 graphCompaction.incrementalWrites 增加，旧快照保留旧代码。重复同步跳过，强制刷新生成新版本 |
| 远程 Git | 本机临时 HTTPS 服务连接 git http-backend，使用独立测试证书和受信 CA，未启用本地镜像映射。首次构图、推送增量更新、无变化跳过均成功，逐次核对 HEAD。未向外部代码托管服务发送事件或凭据 |
| 知识库触发 | 用本机 HTTP 服务接入 GitHub 回调模块。检查签名错误、其他分支、重复投递、匹配的 push、定时调度和同一时间段重复调用。手动 refresh 和首次 bind 均经企业 API 进入队列。未连接实际知识库平台 |
| 保留与删除 | 在隔离数据库中调整记录时间模拟到期。验证过期任务清理后绑定存在，过期快照删除后当前版本可读。开发中图谱删除语句遗漏返回 metadata 导致 503，修复后重新跑通原有删除和版本回归 |
| 测试汇总 | PostgreSQL 与 SQLite 的第一轮组合测试 31 项通过，扩充租约与保留策略后 33 项全部通过。PostgreSQL、SQLite 各 3 项端到端通过，三进程滚动重启通过。Kubernetes 3 项渲染与模型测试通过。OpenAPI 3.0.3 共 23 个路径，Swagger Parser 校验通过 |
| 容器 | 重建 API 和 CLI 镜像，在断网、非 root、只读根文件系统中运行 API、原生分析和独立 Worker。使用同一 Git 提交比较 Worker 与独立索引的提交号和节点数。两次容器复测通过。没有配置 Kubernetes 上下文，未进行真实集群或共享卷压力测试 |

复测时务必使用独立测试库，队列测试会调整全局限额和模拟租约过期。构建 CLI 和镜像后，在项目根目录运行。

```sh
# TEST_DATABASE_URL 只指向隔离的临时 PostgreSQL
npm test --prefix enterprise
npm run test:e2e --prefix enterprise
npm run test:replicas --prefix enterprise
env -u TEST_DATABASE_URL npm run test:e2e --prefix enterprise
npm run test:k8s --prefix enterprise
sh enterprise/test/containers.sh
```
