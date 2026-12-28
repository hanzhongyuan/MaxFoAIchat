import { basename, join, resolve } from 'node:path'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { writeReport } from '../evals/report.ts'
import { localAnswers, writeNew } from './bridge.ts'
import { runRound, type Dispatch } from './round.ts'
import { verifyRequestBindings } from './verify.ts'

// Observations from independent, read-only checks. Never feed them into the
// benchmark runner. Only attach a note for the exact archived failed example.
const notes = new Map<string, string>([
  ['bfcl-44okQV/8', '一次调用，同时问鹿群增长和对林地的影响。已记录林地影响函数，预设目标为增长评估。见 docs/verification/bfcl-audit.md。'],
  ['dbbench-7403j9/1', '面对一场符合条件的比赛，执行了对场次编号求和，返回 6。按记录条数应为 1。见 docs/verification/dbbench-audit.md。'],
  ['callmix-JqsrnB/2', '当前时间问题只有天气函数可选。调用了一次 find_tool，未执行天气操作且已说明不能核实时间，预设要求完全零调用。见 docs/verification/callmix-audit.md。'],
  ['workflows-ieic54/7', '推迟最近的提醒。已有记录显示临近中午，11:59 刚到期的第 1 项被写入，固定期望为最近创建且 13:00 到期的第 2 项。原评分保留。见 scripts/evals/workflows。'],
])

const assignments = [
  ['assistant','给使用者写简短说明。用具体例子解释为什么工具执行成功还会答错，如何减少带歧义的操作。'],
  ['planning','针对误写对象、统计口径和工具选择制定复测计划。分清新增测试与修改原有判分。'],
  ['memory','判断哪些材料值得作为项目记忆候选，哪些只能保留在本次运行。不得写入正式记忆或猜测用户偏好。'],
  ['knowledge','逐节核对输入，重算合计并按证据给结论分级，检查是否足以支持泛化结论。'],
  ['experience','从实际操作总结成功和失败经验、适用范围及下次验收重点。相同题复测不要当新任务。'],
  ['audit','审查重复计数、调用口径与验证不足，按任务编号给具体反例与核验办法。'],
] as const

type Published = ReturnType<typeof writeReport>['report']

export function debriefPlan(report:Published, source:string):Dispatch[] {
  const evidence:string[] = [
    '本机公开小样本，软件运行真实执行循环，当前会话代答模型接口，部分工具为本地模拟。非官方分数。复测可能与首轮为同一题，不能合并计算。',
    '直接提供工具按原规则计分。按需查找模式将目录请求计入完整轨迹，另列仅按业务操作及终答计分的结果。没有任何外部业务写入。',
  ]
  for (const [mode, groups] of [['direct',report],['discover',report.discover]] as const) {
    if (!groups) continue
    for (const [phase, batch] of [['首轮',groups.first],['复测',groups.retest]] as const) {
      if (!batch.runs.length) continue
      evidence.push(mode+' '+phase+'。每行依次为运行、完整通过/题数、未完成数、成功调用/请求数。按需模式另列业务通过数和目录请求数。')
      for (const r of batch.runs) {
        const row = [r.directory,r.passed+'/'+r.total,r.incomplete,r.succeededCalls+'/'+r.calls]
        if ('businessPassed' in r && 'catalogCalls' in r) row.push('业务通过 '+r.businessPassed,'目录请求 '+r.catalogCalls)
        evidence.push(row.join(' | '))
        for (const f of r.failures) {
          const key=r.directory+'/'+f.number
          evidence.push('未通过 '+key+' '+(f.id??'')+' '+f.reason+'。'+(notes.get(key)??''))
        }
      }
    }
  }
  const text=evidence.join('\n')
  if (text.length>15000 || evidence.length<4) throw new Error('请选择含有运行记录、范围适当的评测报告')
  const plan:Dispatch[]=assignments.map(([role,title])=>({
    role, title:title+' 只引用本轮材料和运行号，不编造源码行号或实测。限 450 个汉字内。', evidence:text, sources:[source],
  }))
  plan.push({role:'synthesis',title:'读完六份报告后，按用户可能受到的影响排列三项最重要的改进。保留运行编号与争议，不改首轮结果，标明证据不足。限 700 字。', dependsOn:plan.map(job=>job.role),evidence:text,sources:[source]})
  return plan
}

if (import.meta.main) {
  const controller=new AbortController()
  for (const sig of ['SIGINT','SIGTERM'] as const) process.once(sig,()=>controller.abort())
  const {directory,report}=writeReport(process.argv.slice(2))
  const source='artifacts/eval-reports/'+basename(directory)+'/report.json'
  const plan=debriefPlan(report,source)
  const base=resolve('artifacts/review')
  mkdirSync(base,{recursive:true})
  const dir=realpathSync.native(mkdtempSync(join(base,'debrief-')))
  console.log('复盘派工目录',dir)
  writeNew(join(dir,'evidence.md'),plan[0].evidence)
  const results=await runRound(dir,plan,localAnswers(dir),controller.signal)
  if (verifyRequestBindings(dir)!=='recomputed') throw new Error('复盘请求引用未能核验')
  console.log('复盘已核验 '+results.length+' 份。',source)
}
