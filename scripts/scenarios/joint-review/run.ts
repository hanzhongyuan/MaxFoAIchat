import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { sanitizeText } from '../../../src/harness/copies/index.ts'
import { fingerprint, localAnswers, writeNew } from '../../review/bridge.ts'
import { verifySourcePath } from './verify.ts'
import { runRound, type Dispatch } from '../../review/round.ts'

type Extract = [string, number, number]
// The field round reviews fresh user trials. Keep the exact questions and source selections in the frozen runner.
const field = process.argv[2] === '--field'
const checks: [string, string, Extract[]][] = field ? [
  ['assistant', '试用者刚注册发出第一条消息。结合首轮刷新逻辑和试用说明，找出一个应向使用者交代的真实行为，给出可见的验证办法。', [
    ['ui/host.ts',83,138], ['tests/ui-polling.test.ts',56,115], ['docs/quickstart.md',1,26]]],
  ['planning', '群主把已验收的中英文周报改为签收口径。核对从合稿、裁定到交付还存在什么真实风险，给出一次最小可执行复验，不要重复已经验证的步骤。', [
    ['scripts/scenarios/bilingual-weekly/README.md',1,46], ['src/app/automation/governance.ts',58,78], ['src/app/automation/index.ts',270,315], ['tests/ruling-chain-notices.test.ts',127,183]]],
  ['memory', '用户修改冲突候选，只加句号或换了一句含义。已确认条目之后又变版，判断旧冲突能否被误清除，给最小反例或说明证据不足。', [
    ['src/harness/memory/index.ts',242,282], ['src/harness/memory/index.ts',354,380], ['tests/memory-amend-conflict.test.ts',1,91], ['scripts/scenarios/memory-journey/README.md',1,23]]],
  ['knowledge', '用户问“每批上限是否已经确认，能否保证四批够用”。比较原句等级、全文覆盖和实际适用范围，指出一个答复容易误导的具体情形及应显示的提示。', [
    ['scripts/scenarios/knowledge-journey/README.md',1,42], ['src/harness/knowledge/index.ts',116,137], ['tests/knowledge-coverage-message.test.ts',13,100]]],
  ['experience', '审查文本统计工具返回正确但稿件转述错误，用户纠正时，是否归入正确经验，是否会误伤工具。给出按现有证据可落地的最小改法和验收条件。', [
    ['src/host/learning.ts',64,105], ['src/host/learning.ts',206,284], ['src/harness/skills/experience.ts',116,163], ['tests/learning-repeat-correction.test.ts',75,135]]],
  ['audit', '某次原回归先失败后通过，但中途新增了一项测试。检查记录能证明什么，指出一个误计通过的具体机会，以及如何防止。', [
    ['scripts/review/repair.ts',437,461], ['scripts/review/history.ts',68,121], ['scripts/review/README.md',125,166]]],
  ['architecture', '100 账号在同机分进程运行时，比较排程、服务时间与逻辑设备回执。指出最可能让数据被误读的统计口径，说明采用什么额外衡量标准。', [
    ['docs/verification/p25-live.md',1,38], ['scripts/bench/README.md',1,32], ['scripts/bench/process.ts',23,57]]],
  ['harness', '复核两次独立交付自动生成技能的环节。哪些操作能作为独立成功，重复改稿、自评或用户指出遗漏是否影响自动推荐。指出最紧要的一项验证。', [
    ['docs/verification/learning.md',1,36], ['src/host/learning.ts',303,348], ['src/host/learning.ts',407,454], ['tests/host-self-assessment.test.ts',48,105]]],
  ['product', '文稿发布中途进程退出，审核群主能否知道要核实什么，能否区分恢复原件与正式交付。给出具体改进及一条不能保证的边界。', [
    ['docs/verification/p37.md',1,65], ['src/host/file-text-publication.ts',1,66], ['tests/p37-file-text-recovery.test.ts',39,95]]],
  ['verification', '审核真实群聊在成批写入时的唤醒和重查。判断这些测试证明了哪些消息能恢复，哪些持续负载或失联条件仍需单独复验。', [
    ['src/cloud/server/http.ts',82,144], ['tests/p25-wakeup-liveness.test.ts',95,179], ['tests/p25-wakeup-burst.test.ts',74,102], ['tests/p25-wakeup-burst.test.ts',119,165]]],
] : [
  ['assistant', '第一次试用需要判断演示助手能否替用户核算、正式交付或自动备份。判断当前说明中最易误解的一步，给出可直接替换的提示。', [
    ['docs/quickstart.md', 1, 55], ['docs/verification/practical.md', 1, 21]]],
  ['planning', '对已经验收的简报按新口径返工，要求两个独立子任务分别核数、成稿。列一份能复用旧稿又不把旧结论当新证据的最小计划，并指出一个待验步骤。', [
    ['scripts/scenarios/rework/README.md', 1, 48], ['src/app/automation/governance.ts', 57, 76], ['src/app/automation/index.ts', 1646, 1678]]],
  ['memory', '区分对当前任务有用的结论与值得长期保存的用户要求。核对两套记忆排序是否能据此取代所有检索策略，给出需要人确认的最小建议。', [
    ['docs/verification/memory-retrieval.md', 1, 56], ['scripts/scenarios/memory-pairs/README.md', 1, 26]]],
  ['knowledge', '用原表和两个版本的核对说明重算全年指标。判断哪些关于发起设备和实际费用的结论有证据，以及哪个还需材料。', [
    ['scripts/scenarios/annual/ledger.csv', 1, 15], ['docs/verification/annual-audit.md', 1, 50]]],
  ['experience', '用户确认批量撤回，两个窗口先后完成。提炼一条不会重复丢失待办的可复用处理经验，再找一处未证实的假设。不把同一次执行重放算作多次成功。', [
    ['src/host/knowledge-sync/index.ts',120,198], ['tests/p36-shared-store.test.ts', 59, 106]]],
  ['audit', '核对当前模型签收时保存的字节和正式答复之间的关系。用户修改文件后能否追溯到实收答复，还需哪些交叉检查。', [
    ['scripts/review/bridge.ts', 41, 126], ['tests/review-capture.test.ts', 1, 100], ['scripts/scenarios/joint-review/verify.ts', 131, 197]]],
  ['architecture', '复核为什么 100 个账号的第一次测试没有通过，特别是连接断开后的写入不确定。请提出既保留原始失败又能核对真实效果的最小验收。', [
    ['docs/verification/p25-live.md', 1, 48], ['scripts/bench/client.ts', 29, 48], ['scripts/bench/client.ts', 123, 131], ['scripts/bench/client.ts', 135, 167]]],
  ['harness', '对照模拟发件代码，评估只剩出口记录、保留草稿但无网关记录、缺少工具记录三种情况。看是否仍可能二次发送或打不开列表。', [
    ['src/host/outbound.ts', 175, 270], ['src/harness/model/gateway.ts', 86, 106], ['tests/host-empty-effect-reopen.test.ts', 52, 130]]],
  ['product', '一个人打开会话时后台收信，随后有另一台设备做成员变更。核查已修复的问题以及仍需验证的窗口。给出可实际运行的步骤。', [
    ['src/app/sync/index.ts', 100, 155], ['src/app/sync/index.ts', 336, 383], ['tests/sync-focus-race.test.ts', 23, 69]]],
  ['verification', '核对转发摘要的正反例能否证明接收者看不到原消息，也覆盖普通岗位叫 manager 的情形。指出证据盲区和一个最小附加验证。', [
    ['src/host/forward.ts', 46, 61], ['src/host/forward.ts', 62, 67], ['tests/offline-forward-boundaries.test.ts', 40, 118], ['tests/offline-forward-digest.test.ts', 70, 145]]],
]
const inputRoot = realpathSync.native(resolve('.'))
function extract([file, start, end]: Extract) {
  verifySourcePath(file)
  const full = resolve(file)
  assert.equal(realpathSync.native(full), full)
  assert.ok(full.startsWith(inputRoot))
  const raw = readFileSync(full,'utf8')
  const lines = raw.split(/\r?\n/u).slice(start-1, end)
  assert.ok(lines.length && lines.some(s=>s.trim()))
  const content = [file, ...lines.map((s,i)=>String(start+i)+' '+s)].join('\n')
  const safe = sanitizeText(content, {source:'text'})
  assert.ok(safe.status === 'complete' && safe.text === content, '请另选材料 '+file+' '+start)
  return {source:{file,start,end:start+lines.length-1,sha256:fingerprint(raw)},content}
}
const plan: Dispatch[] = checks.map(([role, question, ranges])=>{
  const sections = ranges.map(extract)
  const evidence = sections.map(s=>s.content).join('\n\n')
  assert.ok(evidence.length < 20_000)
  return {role, title:question+' 只根据本次附上的只读选文回答。中文，320字以内，带原路径和行号。不要调用工具或声称亲测。写清证据不足的地方。', evidence, sources: sections.map(s=>s.source)}
})
plan.push({role:'synthesis', dependsOn:plan.map(job=>job.role),
  title:'请按严重程度给出三项最值得在交付前处理的具体事项和通过条件，再列明哪些数字不能合并。只用十份已验收的分项结论，保留证据位置和不确定性。中文，600 字以内。禁止调用工具、编造实测或自行发布。'})
const args = process.argv.slice(field ? 3 : 2)
if (args.length === 1 && args[0] === '--materials-only') {
  console.log(plan.map(p=>[p.role,p.evidence?.length??0]))
  process.exit(0)
}
assert.equal(args.length,0, '仅支持 --field 以及 --materials-only')
delete process.env.MAXFO_VECTORS_FILE
const root = resolve('artifacts/joint-review')
mkdirSync(root,{recursive:true})
const out = realpathSync.native(mkdtempSync(join(root,'round-')))
writeNew(join(out,'runner-source.txt'),readFileSync(import.meta.filename,'utf8'))
process.chdir(out)
console.log('联合复核目录',out)
const stop = new AbortController()
process.once('SIGINT',()=>stop.abort())
process.once('SIGTERM',()=>stop.abort())
const outputs = await runRound(out,plan,localAnswers(out),stop.signal)
assert.deepEqual(outputs.map(o=>o.role).sort(), plan.map(p=>p.role).sort())
console.log('已确认十份独立工作和一份汇总交付')
