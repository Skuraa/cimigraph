# Kubernetes 部署与验收

[deployment.yaml](../../deployment.yaml) 包含 Web、API、parser、query、indexer、PostgreSQL、Neo4j 和 Redis。query 启动前由 migrate 初始化容器执行数据库迁移。清单开头列出 Secret 和存储要求，每个容器的 env 列出对应变量。

在仓库根目录构建并推送镜像，将清单中六个应用镜像的仓库前缀和版本改为实际发布地址。按需单独执行循环内的命令。

```sh
: "${REGISTRY:?set private registry path}"
for service in web api parser query indexer migrate; do
  docker build -f "Dockerfile.$service" -t "$REGISTRY/cimigraph-$service:1.0.0" .
  docker push "$REGISTRY/cimigraph-$service:1.0.0"
done
kubectl apply -f deployment.yaml
kubectl get pods,pvc
kubectl port-forward service/cimigraph-web 14173:4173
```

indexer 先检查分支提交号。提交或解析设置变化时，在 Pod 的 /tmp 临时目录检出并分析代码，任务结束后清理。query 通过数据库查询图谱。

已有环境升级时，先排空旧任务并停止挂载源码卷的旧副本。旧 PVC 及其历史内容需按存储策略单独处理，见[升级说明](ephemeral-checkout-plan.md)。

## 1. 发布一张或多张图

图谱发布统一走 [受管索引任务](indexing.md)：平台提交 `POST .../index-jobs`，由 [Worker 池](../../deployment.yaml) 领取、构建并在发布事务内切换版本。

## 2. 上线后的业务检查

通过统一入口读取一次目录：

```sh
curl -fsS -H "Authorization: Bearer $TOKEN" \
  http://localhost:14173/api/v1/knowledge-bases/kb-demo/graphs
```

空库测试从同一入口提交索引任务、轮询和订阅进度，核对任务最终成功、图谱可读、影响结果来自发布版本且源码读取入口返回 404。再更新已批准分支，验证下一次刷新。检查无令牌 401、跨知识库 403。端口转发只选单个 Pod，不可当负载均衡验收。监控 5xx、409、412、延迟、数据库连接、磁盘、任务时长和 Pod 重启。令牌轮换时同时保留新旧业务令牌，按实际 Secret 引用重启对应角色，待调用方换完再移除旧令牌。

## 升级已有图谱

1. 备份数据库，暂缓发布，使用迁移账号执行迁移并授予运行账号新增表权限。请为节点、边和双向索引及 WAL 预留空间。
2. 在单独的运维任务中运行以下命令。每张旧图一次事务，从原始页重建索引，保留 revision，可重复执行。未完成时，涉及旧图的关系查询会返回 409，目录和分页可以继续读取。
3. 更新全部 API 和发布端，再恢复发布。旧 Job 如缺少原始行号基准，补建会保留页内数值，需要精确行号时用新 Job 重发。手动 PUT 按一基行号输入。

```sh
DATABASE_URL="$MIGRATION_URL" npm run migrate --prefix enterprise -- --backfill
```
