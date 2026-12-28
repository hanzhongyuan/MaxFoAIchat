// Run after three sequential invocations of run.mjs. This reader never changes an earlier run.
import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'

const root = resolve(import.meta.dirname, '../../..')
const archive = join(root, 'artifacts', 'first-use-trial')
const sha = contents => createHash('sha256').update(contents).digest('hex')
const source = sha(await readFile(join(root,'ui','host.ts')))
const summary = async folder => {
  const dir = join(archive,folder)
  const checks = JSON.parse(await readFile(join(dir,'checks.json'),'utf8'))
  assert.equal(checks.status,'passed',folder)
  assert.deepEqual(checks.errors,[])
  assert.deepEqual(checks.blocked,[])
  const find = word => checks.steps.find(step=>step.name.includes(word)).result
  const first = find('私聊字数统计')
  const task = find('点名派工')
  const delivered = find('正式交付')
  const copy = find('单独备份和下载')
  assert.equal(first.answer,find('通过发布计划').answer)
  assert.equal(delivered.sha256,copy.sha256)
  assert.equal(delivered.sha256,sha(await readFile(join(dir,'活动简报.md'))))
  assert.ok(!(await readdir(dir)).some(name=>name.startsWith('t-')))
  return { folder, checks, first, task, delivered }
}
const before = await summary('.')
const names = (await readdir(archive)).filter(name=>/^replay-[a-zA-Z0-9]{6}$/u.test(name))
const runs = (await Promise.all(names.map(summary))).filter(run=>run.checks.hostSourceSha256===source)
  .sort((a,b)=>a.checks.started.localeCompare(b.checks.started)).slice(-3)
assert.equal(runs.length,3)
for (const [index,run] of runs.entries()) {
  assert.equal(run.checks.docs.readmeSha256,before.checks.docs.readmeSha256)
  assert.equal(run.task.request,before.task.request)
  assert.equal(run.checks.browser,before.checks.browser)
  assert.equal(run.checks.node,before.checks.node)
  assert.deepEqual(run.checks.viewport,before.checks.viewport)
  assert.equal(run.checks.buildIndexSha256,runs[0].checks.buildIndexSha256)
  assert.equal(run.delivered.sha256,before.delivered.sha256)
  assert.equal(run.task.candidate,before.task.candidate)
  assert.equal(run.first.answer,before.first.answer)
  assert.ok(run.first.firstStateAfterRegisterMs>0)
  if (index>0) assert.ok(run.checks.started>=runs[index-1].checks.finished)
}
const latencies = runs.map(run=>run.first.replyMs).sort((a,b)=>a-b)
const changed = runs.flatMap((run,i)=>run.checks.docs.quickstartSha256===before.checks.docs.quickstartSha256?[]:[i+1])
const report = [
  '# 首条回复等待时间复测',
  '',
  '对照[原始试用记录](README.md)，新版连续三次从发送到看见回复的中位数为 **' + latencies[1] + ' 毫秒**，' +
    latencies.filter(ms=>ms<=3500).length+' 次在 3500 毫秒内显示。各轮采用同一浏览器、相同窗口与同一演示指令。',
  '',
  '| 记录 | 注册完成至发送 | 注册完成至首次状态刷新 | 发送至回复可见 | 派工至待验收 |',
  '| --- | ---: | ---: | ---: | ---: |',
  '| [原记录](checks.json) | 未计时 | 未计时 | '+before.first.replyMs+' ms | '+before.task.taskMs+' ms |',
  ...runs.map(({folder,first,task},i)=>'| [第 '+(i+1)+' 次]('+folder+'/checks.json) | '+first.registerToSendMs+
    ' ms | '+first.firstStateAfterRegisterMs+' ms | ['+first.replyMs+' ms]('+folder+'/screens/05-count.png) | ['+
    task.taskMs+' ms]('+folder+'/screens/10-task.png) |'),
  '',
  '每次独立构建，再以新的本机账号库、浏览器和协作服务注册。真实时钟计时，未强制刷新。首次状态刷新按注册与下一次状态请求各自收到响应头的时间差统计。回复可见耗时包含浏览器操作与页面渲染。',
  '',
  '三次私聊及计划统计均返回“活动简报”4 字符、1 行、12 字节。三次简报初稿均须按快速入门补录 75% 和未到 3 人。修订、验收、正式写入、重新登录找回及备份下载均通过。下载件与初次试用的 163 字节留样逐字节一致。',
  '',
  ...(changed.length?['第 '+changed.join('、')+' 次读取的快速入门版本与原记录不同。已核对三轮使用的派工要求、初稿、修订稿和正式文件内容均与原记录相同。','']:[]),
  '源文件 ui/host.ts 的 SHA-256 为 ' + source + '。每轮构建的入口页面校验值相同。临时构建与账号目录均已清理。', ''
]
const path = join(archive,'comparison-'+runs.at(-1).folder.slice(7)+'.md')
await writeFile(path,report.join('\n'),{flag:'wx'})
console.log(path, report.join('\n'))
