# 无头装配与受控升级

从 [index.ts](./index.ts) 导入。使用 Node.js 24 在仓库根目录运行 `node --test tests/kernel-assembly.test.ts`。其中五个进程中断用例使用独立临时目录及磁盘 SQLite。

## 随宿主发布的服务

```ts
import { createAssembly } from './src/kernel/assembly/index.ts'

const host = createAssembly([{
  id: 'org.example.normalize',
  methods: {
    clean: {
      input: { type: 'string', maxLength: 4096 },
      output: { type: 'string', maxLength: 4096 },
      effect: 'pure',
      handle: input => String(input).replace(/^ +| +$/g, '')
    }
  }
}], { partitionId: 'example-local' })

await host.start()
try {
  if (host.status !== 'SERVING') throw new Error(host.status)
  console.log(await host.invoke('org.example.normalize', 'clean', '  Hello  '))
} finally {
  await host.stop()
}
```

每个信任分区创建独立宿主。这个简写仅供宿主内建代码使用，省略版本时契约版本为 `1.0.0`。可用 `host.inspect()` 读取状态、缺失依赖、激活号和资源计数。调用只传普通 JSON，不能传凭据对象、函数或数据库句柄。显式声明 `permission` 的方法须由宿主提供 `authorize`。权限判断可能在同一次调用中执行多次，不应在该回调里消费批准。

## 清单、实例和调用

- [类型定义](./types.ts) 区分静态 `AssemblySpec` 与执行器 `Loaders`。`preflight(spec, options)` 计算只读计划。精确契约写作 `org.example.normalize@1.1.0`，绑定槽为 `org.example.normalize@1`，提供者键为 `org.example.clean#main`。新计划传入 `locked: old.plan.bindings` 可保留已有选择。制作受信启动快照时应同时保存计划摘要和原始输入。
- `new AssemblyHost(spec, loaders, options)` 要求宿主通过 `trust` 核实包、插件与模式。未提供 B 模式的 `isolated(node, context, plan)` 适配器时，相关装配会被拒绝。适配器负责验证进程隔离及协议、提供服务代理并登记回收。A 模式依赖受信代码协作退出，不能强制终止阻塞的同步计算。
- 通过 `restore(plan)` 打开权威存储、执行写读验证，返回已生效的 `{ profileId, planRev, digest }`，例如 `new Publication(store, plan.profileId).read()`。任一字段不符，宿主进入 `SAFE`，阻断 L2，保留原计划和存储记录。`inspect().configMismatch` 给出启动清单和权威存储各自的修订号、固定来源标签及 Profile 和摘要的比对结果。旧回调仍可只返回摘要，这时回读修订号和 Profile 比对结果为 `null`。回读异常也会进入 `SAFE`。未注入此回调只能验证当前装配本身。宿主处于 `DEGRADED` 时按 `inspect()` 的健康状态开放单项能力。
- 通过 `openScope(id, template, parentId)` 创建子域。模板可用 `scopes: { project: { bindings: { 'org.example.normalize@1': 'org.example.local#main' } } }` 指定同槽的 `single` 实现。预检要求提供者已启用并声明 `exportToChildren: true`，保留根契约已有方法的权限和副作用声明。根域的选择、`multiple` 指名和 `pipeline` 步序仍由装配计划确定。
- 宿主和插件调用都取最近的绑定，继续遵守祖先的 `deny`、调用授权及依赖的版本和指名约束。局部实现被拒绝或停用时，调用失败，父域实现不会接替。改绑须重新预检并切换计划。示例见[局部绑定测试](../../../tests/kernel-local-binding.test.ts)。
- 直接 `invoke` 每次解析独立临时实例。需要连续使用一个临时对象时，调用 `resolve` 得到绑定作用域与激活号的句柄，用完调用 `release()`。提供者重新激活后须重新解析。实例通过 `context.defer` 登记释放器。
- 普通服务调用最多持续 30 秒。长任务通过写方法调用 `ctx.trackJob(workRef, launch)`，先登记后启动，随即返回工作编号。传入的 `launch(signal)` 负责把工作交给[工作引擎](../work/index.ts)，返回的 Promise 应等作业结束或到达已持久保存的安全点后再完成。作业取消信号独立于短调用的截止时间，作业结果与失败仍由工作引擎记录。装配内的 `pipeline` 固定一次物理调用的服务顺序、接口与激活代次。
- 非幂等写入与 `external` 调用需要调用方传入稳定的 `operationId`。每次真实尝试还应传入相应的 `attempt`。外部动作必须接入 `external(access, input, context, run)`，由可信适配器先向[效果账本](../effects/index.ts)登记、取得批准并核实是否已经执行。只有实际放行才调用一次 `run()`。超时或异常后按原操作查询，不能凭新的调用号自动重发。

## 本地制品与发布

`PackageCatalog` 接收本地显式导入的文件集合和 Ed25519 签名。签名覆盖 `packageBytes(manifest)`，清单逐文件锁定字节数和 SHA-256。发布者公钥、允许模式、最低版本与撤销清单由受信宿主提供。安装操作不执行脚本。加载器需使用 `entry` 返回的已核验字节，避免再从可变路径读取。在线发布链、平台沙箱和第三方 Schema 隔离编译另行接入。

`Publication` 和 `PackageCatalog` 应共用同一事务存储。首次初始化使用 `initial`，之后调用 `preview` 查看受影响的插件和引用。通过 `reference` 与 `controlChanged` 将在途工作、授权及删除水位变化登记在同一事务中。经有权者批准后，`publish` 先用独立试运行加载器和未接通正式出口的资源做探测。宿主的 `verifyData` 负责验证影子数据、未决事项和各版本的可读性。只有核验通过且修订未变，才提交唯一活动指针并重新启动正式宿主。

受控重启的准备期暂停整个宿主的新作业、写入和外发。默认最多等待在途作业 180 秒，超时返回 `BUSY`，旧代恢复接单，待发布方案仍可重试。这段等待独立于关停时默认 20 秒的排空时间和 5 秒的清理时间。仅替换服务时，迁移验证期间受影响的插件和依赖它们的插件暂停，独立分支仍可处理短读。切换数据代时整个宿主暂停。提交前可用 `signal` 取消，提交后按活动指针恢复。成功切换会重建全部激活，持有旧句柄的调用方需要重新解析。

外层进程在子进程就绪后调用 `watchHost(child, {onFence})`，子进程在主线程安装 `answerHostHeartbeat()`。看门狗默认每 10 秒发起新挑战，连续三次超时会隔离并请求终止该子进程。正常关停前先调用 `guard.close()`。单次 `await guard.probe()` 只能证明当前主线程及时回应，执行资格仍由相应的授权与续租机制核实。

若发布答复丢失，先查 `history(id)` 和 `read()`。使用 `recover` 按活动指针重建，避免再次迁移。放弃未提交方案用 `discard(id)`。旧版本回退须按更高的计划代次重新发布。旧包在所有 Profile、迁移和回退引用释放前受保护。收件、检查点、外部效果和异常退出由相应责任模块通过 `pin` 显式登记及解除。保留期结束且获准后才调用 `releaseRollback(id)`。

[测试](../../../tests/kernel-assembly.test.ts)覆盖独立进程在五个发布边界退出后恢复。真实断电、操作系统隔离、外部服务回执与生产迁移仍须在对应环境验收。
