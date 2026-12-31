# Kubernetes 部署与验收

[deployment.yaml](../../deployment.yaml) 包含 Web、Python 后端、Node.js 索引器、PostgreSQL、Neo4j 和 Redis。后端 Pod 启动时先运行 migrate 初始化容器。按清单开头的说明创建 Secret，在各容器的 env 下核对必填和可选参数。

```sh
: "${REGISTRY:?set private registry path}"
for service in web backend indexer migrate; do
  (cd "services/$service" && docker build -t "$REGISTRY/cimigraph-$service:1.0.0" .) || exit 1
  docker push "$REGISTRY/cimigraph-$service:1.0.0" || exit 1
done
```

将清单中四个应用镜像改为实际发布地址，执行以下命令。

```sh
kubectl apply -f deployment.yaml
kubectl port-forward service/cimigraph-web 14173:4173
```

索引器按分支提交号和解析设置判断是否需要构图。临时检出目录随任务清理，后端直接查询数据库。

## 1. 发布一张或多张图

图谱发布统一走 [受管索引任务](indexing.md)：平台提交 `POST .../index-jobs`，由 [Worker 池](../../deployment.yaml) 领取、构建并在发布事务内切换版本。

## 2. 上线后的业务检查

通过统一入口读取一次目录：

```sh
curl -fsS -H "Authorization: Bearer $TOKEN" \
  http://localhost:14173/api/v1/knowledge-bases/kb-demo/graphs
```

空库测试从同一入口提交索引任务、轮询和订阅进度，核对任务最终成功、图谱可读、影响结果来自发布版本且源码读取入口返回 404。再更新已批准分支，验证下一次刷新。检查无令牌 401、跨知识库 403。端口转发只选单个 Pod，不可当负载均衡验收。监控 5xx、409、412、延迟、数据库连接、磁盘、任务时长和 Pod 重启。令牌轮换时同时保留新旧业务令牌，按实际 Secret 引用重启对应角色，待调用方换完再移除旧令牌。
