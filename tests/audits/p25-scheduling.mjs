// Node 24: node tests/audits/p25-scheduling.mjs
// Offline reconstruction of the fixed live100 run. No server, clock replay or DB.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { workload } from '../../scripts/bench/plan.ts'

const file = 'p25-live100-2000.json'
const r = JSON.parse(readFileSync(new URL('../../artifacts/bench/' + file, import.meta.url), 'utf8'))
const { opts: o, plan: p, measurement: m } = r
const { accounts: n, seconds, concurrency: width } = o
const { counts: c, latencyMs: l, concurrency: pool } = m
assert.deepEqual([r.version, n, seconds, width, o.domains, o.profile, o.payloadPercent, o.omit, o.loopback],
  [1, 100, 1800, 8, 'mixed', 'collaboration', 100, 'none', true])
assert.deepEqual(p, workload(o))
assert.equal(r.ok, false)
assert.equal(m.failures['delta/ECONNRESET'], 1)
assert.equal(m.rejected['control.append/ECONNRESET'], 1)

// traffic.body() uses unpadded base64url, 28 bytes of envelope per chunk.
// chat.page() limits ciphertext to 2 MiB, excluding JSON metadata.
let pages = 1, used = 0
for (let left = p.historyBytes; left > 0; left -= 320_000) {
  const bytes = Math.ceil((Math.min(left, 320_000) + 28) * 4 / 3)
  if (used + bytes > 2 * 1024 ** 2) { pages++; used = 0 }
  used += bytes
}
assert.equal(l['chat.messages'].n, c.bodyChunks + 2 * c.messages + n * pages)

// Mirror mix() in scripts/bench/index.ts. Count induced RPC work at its
// parent's deadline. This does NOT reconstruct wall-clock request timestamps.
const bin = () => ({ jobs: 0, delta: 0, snapshot: 0, hot: 0, rpc: 0, deliveries: 0 })
const bins = Array.from({ length: seconds }, bin)
const ms = seconds * 1000
const due = (i, count) => i * ms / count
const job = (t, rpc) => {
  const b = bins[Math.floor(t / 1000)]
  b.jobs++
  b.rpc += rpc
  return b
}
const total = (start = 0, end = seconds) => bins.slice(start, end).reduce((a, b) => {
  for (const key of Object.keys(a)) a[key] += b[key]
  return a
}, bin())
for (const type of ['model', 'tool']) {
  const count = n * p[type]
  const calls = p.sizes[type].reduce((sum, size) => sum + 2 * Math.ceil(size / 320_000), 0)
  for (let i = 0; i < count; i++) job(due(i, count), calls)
}
const parts = Math.ceil(p.sizes.snapshot / 250_000)
assert.equal(parts * p.expected.snapshots, l['control.chunk'].n)
const snapshotCalls = 2 * parts + 2 // stage, commit, sync, chunk
let lastSplit, firstHot
for (const type of ['delta', 'snapshot']) {
  const count = n * p[type]
  for (let i = 0; i < count; i++) {
    const t = due(i, count)
    const hot = i * 3 >= count * 2 || i === count - 1
    // The first delta per domain is replayed. The first snapshot per domain
    // adds a rejected incomplete commit and a status read.
    const b = job(t, type === 'delta' ? 2 + Number(i < n) : snapshotCalls + 2 * Number(i < n))
    b[type]++
    if (hot) b.hot++
    if (type === 'delta' && !hot) lastSplit = t
    if (type === 'delta' && hot) firstHot ??= t
  }
}
for (let i = 0; i < seconds; i++) job(i * 1000, 8)
for (let i = 0; i < p.messages; i++) {
  const large = i * 3 >= 2 * p.messages || i === p.messages - 1
  // Send and receipt per user, one page and ack per device. First-round replay per group.
  const b = job(due(i, p.messages), 6 * n + (i === 0 ? p.groups : 0))
  b.deliveries += 2 * n * (large ? n : 10)
}
for (let i = 0; i < p.expected.attachments; i++) job(due(Math.floor(i / p.groups), p.attachments), 16)
job(p.firstReconnectMs, n * (1 + pages))
job(p.firstReconnectMs, 8) // cursorProbe

const all = total()
const end = total(1200)
const split = all.delta + all.snapshot - all.hot
const renewals = l['control.renew'].n - c.staleWritersRejected
const gap = all.delta - c.deltas
assert.equal(gap, 1)
assert.equal(p.expected.recoveryBytes - c.recoveryBytes, p.sizes.delta * gap)
assert.equal(l['control.append'].n, all.delta + n + 3) // first-domain replays and cursor probe
assert.equal(l['control.sync'].n, all.delta + all.snapshot + 2 - gap)
assert.equal(c.splitCommits, split - gap)
assert.equal(c.hotCommits, all.hot)
assert.equal(c.snapshots, all.snapshot)
assert.equal(c.delivered, all.deliveries)
assert.equal(all.jobs, l.scheduleLag.n)
assert.equal(all.rpc + renewals - gap, c.requests)
assert.equal(end.hot, end.delta + end.snapshot)
assert.equal(end.hot, all.hot)
assert.equal(Math.max(...bins.map(b => b.rpc)), bins[600].rpc)
const maxOther = Math.max(...Object.entries(l)
  .filter(([k]) => k.startsWith('scheduleLag.') && k !== 'scheduleLag.delta').map(([, h]) => h.max))
assert.ok(l.scheduleLag.p99 > maxOther + 1000)
const tail = all.jobs - Math.ceil(all.jobs * 0.99) + 1
const serial = 2 * end.delta + snapshotCalls * end.snapshot
const interval = ms / all.delta
const nonReconnect = Math.min(width, p.groups) * width + 5 * width + 2
assert.equal(pool.maxInflight, width)
assert.ok(pool.maxPending > nonReconnect + n / 2)
const halfPassed = p.firstReconnectMs + l['scheduleLag.reconnectBurst'].max + l.recovery.p50
const burstMs = l.reconnectBurst.max
const duringBurst = Math.ceil(burstMs / interval)
assert.ok(duringBurst < tail)
const serialBudget = (ms + m.drainMs - firstHot) / serial
const row = (start, stop) => {
  const b = total(start, stop)
  return '| ' + [stop === start + 1 ? start : '[' + start + ', ' + stop + ')', ...Object.values(b)].join(' | ') + ' |'
}
const lag = l['scheduleLag.delta']
console.log(`# P25 百账号排程复核

原件 artifacts/bench/${file}，开始于 ${r.startedUTC}。执行 node tests/audits/p25-scheduling.mjs 可复算。脚本只读取原报告和工作量定义。原结果 ok=false。

## 能从报告定位的峰值

- 排程延后 p99 为 ${l.scheduleLag.p99} ms。除增量外各类最大值只有 ${maxOther} ms，故全体 ${all.jobs} 笔中处于 p99 所在桶及以上的至少 ${tail} 笔均为增量。增量 p99 为 ${lag.p99} ms，最大 ${lag.max} ms，相当于约 ${Math.round(lag.max / interval)} 个计划间隔。报告没有逐秒时延，无法定位这批增量的确切时刻。
- 请求峰值可以定位。在途和排队合计峰值 ${pool.maxPending}，其中在途 ${width}，等候 ${pool.maxPending - width}。小群最多 ${Math.min(width, p.groups)} 组同时推进，每组 ${width} 个异步任务。再加模型、工具、增量、快照、附件各 ${width} 个，控制和旧游标各 1 个，重连以外合计不超过 ${nonReconnect}。因此峰值时至少 ${pool.maxPending - nonReconnect} 台副端正在请求。重连在第 600 秒开始，约 ${(halfPassed / 1000).toFixed(1)} 秒已有半数副端完成，故请求峰值必在这段时间内。
- 重连持续约 ${(burstMs / 1000).toFixed(3)} 秒，其间至多 ${duringBurst} 笔增量到期。至少 ${tail - duringBurst} 笔极慢增量的计划时间在该窗口外。重连仍可能拖慢后续工作。
- 分散域计划 ${split} 笔、成功 ${c.splitCommits}，集中域计划 ${all.hot} 笔、成功 ${c.hotCommits}。快照全数成功，唯一一次 control.append 连接重置缺了 ${p.sizes.delta} 字节，属于计划时间不晚于 ${lastSplit / 1000} 秒的分散增量。计数不能确定实际断线时间或原因。

## 按计划到期时间分摊的工作量

首三行为半开区间，其他行为所选单秒。每项工作引出的 RPC 全部记在计划开始秒，含固定重放、缺片检查和旧游标探针。实际会分多秒执行。投递数按每台设备逐条核对计，不等于请求数。

| 相对秒 | 排程任务 | 增量 | 快照 | 集中域写入 | 计划 RPC | 消息投递 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
${[row(0, 600), row(600, 1200), row(1200, 1800), ...[0, 600, 1200, 1260].map(i => row(i, i + 1))].join('\n')}

每 ${interval} ms 投放一笔增量，每秒 ${Math.min(...bins.map(b => b.delta))} 至 ${Math.max(...bins.map(b => b.delta))} 笔。每 10 秒同一轮排 100 条消息，每 60 秒另有 10 份附件。第 600 秒还安排了 100 台副端各 1 次状态请求和 ${pages} 页历史，另加 8 次旧游标请求。全程共 ${all.rpc} 次计划 RPC，另有 ${renewals} 次按需续租，失败增量少 1 次同步，合计 ${c.requests}，与原报告一致。

## 串行容量与计时

- 第 ${firstHot / 1000} 秒起增量都进入同一个域，快照从第 1206 秒集中。最后 600 秒内，${end.delta} 笔增量各需追加、回读两次 RPC，${end.snapshot} 份快照各需 ${snapshotCalls} 次，串行合计 ${serial} 次。按最终排空时刻计算，平均每次最多可用 ${serialBudget.toFixed(2)} ms，含取槽等待、校验等成本，尚未扣续租和空闲时间。这个上界不能当作每个时段的实测均值。
- 全场共用 ${width} 个 RPC 槽，增量有 ${width} 个异步任务。每个域的 Promise 链连同接收端读回和校验一起串行。群消息每轮核对量在第 1200 秒从 2000 增至 20000，共享请求池。增加生成端并发无法解除同域串行。
- 排程延后从计划时刻算到任务启动。域内排队 p99 ${l.domainQueue.p99} ms、RPC 取槽等待 p99 ${l.clientQueue.p99} ms 均发生在启动之后。按接口统计的 RPC 耗时不含取槽等待。暂停回执 p99 ${l.controlReceipt.p99} ms 从实际启动算，另有控制排程 p99 ${l['scheduleLag.controlCycle'].p99} ms，两个分位不能相加。群送达包含整组发送、分页和核对。末尾多跑 ${m.drainMs.toFixed(2)} ms 仅说明结束前积压已基本排空。

## 建议

先单测桌面端重连。src/host/desk.ts 按超过 100 条切换首屏同步，src/app/sync/index.ts 会继续读取因字节限制截短的页。本样本 32 条历史就需 ${pages} 页。建议为普通前台历史补拉试加页数预算，让后台已有的 #fill 继续追赶。只按已核验的连续游标确认收讫，移交等必须完整同步的操作保持原条件。

真实客户端发布项目快照，不逐笔执行压测的双端增量往返。复验保留原负载，另记每秒计划量、实启量、最老待办、域别、排队及从计划到回执的配对耗时，再比较相同流量的分散和集中两组。当前为同进程回环与 SQLite 数据，不能直接推断异机生产容量。

依据为 scripts/bench 下的 index.ts、traffic.ts、control.ts、metrics.ts 和 client.ts，历史分页见 src/cloud/chat/messages.ts，实际快照路径见 src/host/control-snapshots.ts。`)
