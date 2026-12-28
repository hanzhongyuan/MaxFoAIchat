# 持久事件与定向请求

每个活动写入域由受信宿主持有一个 `EventBus`。宿主负责核验账号、写者资格、发送来源、授权代次和契约。只把目标事件副本与取消信号交给处理器。生产装配使用本地文件数据库或已取得写权的 `DomainStore`。下面的内存示例仅用于本地测试。

```ts
import { EventBus } from './index.ts'
import { SqliteStore } from '../store/index.ts'

const store = new SqliteStore()
const bus = new EventBus(store, {
  spaceId: 'demo',
  authorize: gate => gate.spaceId === 'demo' && gate.scopeId === 'report',
})
bus.start()
bus.openScope('report')
bus.subscribe({ id: 'checker', endpoint: 'worker', scopeId: 'report', type: 'check' })

const request = bus.publish({
  id: 'check-1', source: 'planner', scopeId: 'report', type: 'check',
  target: 'checker', replyType: 'checked', data: { inputRef: 'version-7' },
})
await bus.drain({
  checker: ({ event }) => ({
    writes: [{ id: 'record', expectedVersion: 0, value: event.data }],
    checkpoint: { next: 'review' },
    reply: { type: 'checked', data: { recordId: 'record' } },
  }),
})
store.transaction(() => {
  const reply = bus.takeReply(request.key)
  if (reply) store.set('demo.review', request.key, reply.data)
})
bus.stop()
store.close()
```

## 哪一笔事实已经成立

| 操作 | 成立的事实 |
| --- | --- |
| `publish` | 固定当前受众，保存事件与每个目标的进度。重复来源和编号返回同一收据，内容变化报冲突 |
| `claim` | 当前就绪目标持有一次短租约，尚未入箱 |
| `accept` 与 `ack` | 目标已持久收件。ACK 丢失可复查原收据 |
| `commit` | 保存业务变更、消费标记、检查点和后继通知。可选择同时答复 |
| `respond` | 沿原投递资格单独答复。只有指定收件入口能提交匹配的结果类型 |
| `reply` 与 `takeReply` | 前者查回执。后者只允许获准调用方消费一次，应与恢复工作同事务执行 |

## 接入和恢复

- 业务认领前，在同一存储事务中通过 `reserve` 锁定必达目标和最大正文空间。正式发布传入原 `reservationId`。未获准的候选可由有管理权和查阅权的宿主查 `blockedPublication`。
- `drain` 只处理调用方提供的就绪入口。每批最多 8 次本地交接可以合并落库，成功后才在事务外调处理器。它执行有限工作，宿主在启动、就绪变化、新发布或 `nextWakeAt()` 到期后驱动下一轮。运行期间不必把计时器写进状态库。
- 处理器计算可重做。无法重复的外部动作要另行登记操作号并查原回执。观察者异常只隔离对应收件。超时会发出取消信号，不能强行中断同进程同步代码。
- 换宿主先取得写权，再 `start()`。换实现先暂停对应队列，宿主核对契约和未结工作后调用 `transfer`，最后恢复认领。撤权时调用 `unsubscribe`，再次订阅另用新号。
- 导入含事件的域时使用 `domain.publish(snapshot.digest, reader => validateEventSnapshot(reader, { spaceId, writerDomainId }))`。宿主另验清单来源、内容摘要、设备授权和删除水位。只有 ACK 而缺入箱记录时不能切换。
- 跨域请求由受信路由固定收件入口和操作号。接收域独立提交。路由验证真实答复后才可向源域交回应答。网络传输与外部服务核对由相应适配器承担。

从仓库根目录运行 `node --test tests/kernel-events.test.ts`。测试包含独立进程在 SQLite 事务前后退出、丢 ACK 后连续重启、撤权途中中断、迁移和不完整快照。
