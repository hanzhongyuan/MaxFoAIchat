# T28、T34 的 Windows 进程树回收

**修复后 9 项专项测试全部通过。** 生产启动器仍拒绝派生。用测试工厂预置三代 Node 进程后，握手版本不兼容、注册不符、正常停止与停止超时四种场景下，普通组和分离组都没有存活后代。修复前分离组四例均有两个后代继续运行。

## 检查范围

[验收矩阵](../../10-微内核基线/微内核验收矩阵-v1.0.csv)要求 T28 启动失败时不发布服务并收回进程树，T34 关闭时收回 B 留下的后代。这里使用 Windows x64、Node.js v24.19.0 和仓库自带的[受信 RPC 插件](../../tests/fixtures/rpc/plugin.mjs)。T34 另有 [A 主线程卡死的看护用例](../../tests/kernel-assembly.test.ts#L908)。

[第一例](../../tests/kernel-tree-lifetime.test.ts#L19)直接调用[生产启动器](../../src/kernel/rpc/launcher.ts)，运行只读自身脚本的受信 Node 工作进程。工作进程报告 `process.permission.has('child')` 为 `false`，尝试运行同一 Node 的 `--version` 收到 `ERR_ACCESS_DENIED`。生产 B 的默认权限没有开放派生。

其余八例通过[独立导入](../../tests/kernel-tree-lifetime.test.ts#L31)向原有 `RpcSupervisor` 提供[测试启动工厂](../../tests/fixtures/rpc/tree-launcher.ts)。只有这个工厂允许[本地夹具](../../tests/fixtures/rpc/tree.mjs)创建子进程和孙进程。两组都使用忽略标准输入输出的后代，分离组只在第一代子进程设置 `detached: true`。先等孙进程写下自己的进程号和父进程号，根进程才开始应答握手。每例独占临时目录，检查启动、调用和关闭均走仓库原有的 RPC 连接与监督器。

## 修复前的反例

首次完整运行共 9 例，5 例通过，4 例失败，未跳过任何用例。生产启动器拒绝派生的检查通过。下表列出测试工厂预置进程树时的结果。数字表示根进程退出、宿主名额归零后再等 500 毫秒，仍能响应测试标记的后代数。

| 编号与触发条件 | 监督器返回的状态 | 普通子进程 | 分离子进程 |
| --- | --- | ---: | ---: |
| T28，协议版本无交集 | `INCOMPATIBLE`，进入 `QUARANTINED`，后续调用被拒 | 0 | 2 |
| T28，注册服务版本与声明不符 | `INCOMPATIBLE`，进入 `QUARANTINED`，后续调用被拒 | 0 | 2 |
| T34，成功调用后正常应答停止 | `CLOSED` | 0 | 2 |
| T34，成功调用后忽略停止请求 | `CLOSED` | 0 | 2 |

四个失败均落在[后代清零断言](../../tests/kernel-tree-lifetime.test.ts#L135)。单独重跑分离组，四例再次在同一处失败。原监督器只终止直接持有的工作进程。测试工厂当时用根进程的 `close` 事件报告退出，分离的子进程及其孙进程仍能返回各自的进程号。这说明只观察直接进程和名额不足以确认整树退出。上述反例的前提是测试工厂允许建立进程树。

## 接入 Windows Job Object

[测试工厂](../../tests/fixtures/rpc/tree-launcher.ts#L23)与[生产启动器](../../src/kernel/rpc/launcher.ts#L83)共用 [`spawnNodeWorker`](../../src/kernel/rpc/worker-job.ts)。[管理进程](../../ops/worker/Worker.cs)在创建 Node 进程时把它加入 Job，关闭最后一个 Job 句柄时回收整树。生产 Job 的工作进程上限为 1。仅在这八项进程树测试中，上限为 3，分别容纳根进程、子进程和孙进程。持有 Job 的 Windows 管理进程单独记录。

测试[核对管理进程已退出](../../tests/kernel-tree-lifetime.test.ts#L111)，同时按管理进程、Node 根进程、子进程、孙进程逐级核对父子关系。启动失败时的错误码、就绪状态、可调用性、名额、根进程及后代清零断言保持不变。前后使用同一份 `tree.mjs`，其 SHA-256 为 `eca0e25c41cd3a26ebac1cfd01b11ce2caa983f3cbc8ebe1940f1a555cfd64bd`。

## 如何核对

每次运行只检查本例记录并核对过父子关系的进程号。`process.kill(pid, 0)` 只查询存在性。观察期结束后测试才在本例目录写入 `observe`。仍在运行的后代各自写下进程号并自行结束。测试等到全部退出，再清理目录。夹具还有独立的 10 秒上限，触发上限会留下失败标记。测试不会向其他应用发送停止请求。

单独复跑分离组 4 例通过，专项文件 9 例通过。与[原 RPC 测试](../../tests/kernel-rpc.test.ts)串行合跑共 29 例通过，另有 2 例装配测试通过，合计 **31 个不同用例**，零失败、零跳过。装配测试分别核对 B 启动失败后不会调用 A 加载器，以及 A 主线程阻塞时外层看护可以独立发现并隔离。定向 TypeScript 检查通过。

在仓库根目录运行以下命令。Windows x64 源码环境首次运行用[本机构建脚本](../../ops/worker/build.mjs)编译管理进程，非 Windows 平台会跳过本专项文件。

```powershell
node --test --test-concurrency=1 --test-reporter=spec tests/kernel-tree-lifetime.test.ts
node --test --test-concurrency=1 --test-reporter=spec --test-name-pattern="independent child" tests/kernel-tree-lifetime.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/kernel-rpc.test.ts tests/kernel-tree-lifetime.test.ts
node --test --test-concurrency=1 --test-reporter=spec --test-name-pattern="T28|T34|T11/KX04|R-17 A stalled" tests/kernel-rpc.test.ts tests/kernel-assembly.test.ts
```

本次测试限定于本地受信夹具。它不覆盖 T33 的目标安装环境隔离、发布制品或非受信插件验收。
