import { mkdirSync,mkdtempSync,realpathSync } from 'node:fs'
import { resolve,join } from 'node:path'
import { reviewRoles } from '../../src/app/defaults/index.ts'
import { reviewMaterials } from './materials.ts'
import { localAnswers } from './bridge.ts'
import { runRound } from './round.ts'

const titles:Record<string,string>={
  architecture:'复核微内核、长作业、发布和持久化之间的衔接。',
  harness:'复核运行循环、上下文、模型、工具和任务审查，重点检查分支边界。',
  product:'检查从客户端指派到协作、消息确认、工作区交付的实际链路。',
  verification:'评估现有测试能否证明异常重启、并发和版本回退的承诺。',
  synthesis:'阅读已接收的四方审查意见，按证据核实可复现性，合并同因项，形成中文修订优先级与验收建议。',
}
const root=resolve('artifacts/review')
mkdirSync(root,{recursive:true})
const path=realpathSync.native(mkdtempSync(join(root,'round-')))
const signal=new AbortController()
process.once('SIGINT',()=>signal.abort())
process.once('SIGTERM',()=>signal.abort())
try{
  const plan=reviewRoles.map(role=>{
    const title=titles[role]+' 只用提供的证据。给出具体场景与文件行号，证据不足的单列，优先找影响用户的真实问题。'
    if(role==='synthesis')return {role,title,dependsOn:reviewRoles.filter(x=>x!==role)}
    const input=reviewMaterials(role)
    return {role,title,evidence:input.text,sources:input.files}
  })
  console.log('本轮仅在本机运行，输出目录',path)
  const receipts=await runRound(path,plan,localAnswers(path),signal.signal)
  console.log('本轮已收到 '+receipts.length+' 份符合原始答复的文件')
}catch(error){
  console.error('本轮停止',error instanceof Error?error.message:'本机服务不可用')
  process.exitCode=1
}
