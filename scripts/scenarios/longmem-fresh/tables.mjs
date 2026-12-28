import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { directory } from './plan.ts'
import { sha256 } from '../longmem/data.ts'

const root = join(directory,'diagnostic')
const data=readFileSync(join(root,'coverage.json'))
assert.equal(sha256(data),'a780f4a62c7f3ebb04de0b3f7ec4711f670245ec3037453513a1a2bd85945e32')
const {rows,tags,totals}=JSON.parse(data)
const modes=Object.keys(tags)
const short=['前10','前20','前40','前60','全部排名','整会话','补用户','会话用户','用户前10','全用户','原库']
const table=(header,lines)=>[header,header.map(()=> '---'),...lines].map(parts=>'| '+parts.join(' | ')+' |').join('\n')
const summarize=(name,t)=>[tags[name],t.count,t.hits+'/44',t.full+'/12',t.selectionLoss,t.contextLoss,
  t.preparedHits+'/44',t.preparedFull+'/12',t.paused.length,t.candidateOverallChars,t.inputTokensApprox]
const detail=(mapper,keys=modes)=>table(['题',...keys.map(k=>short[modes.indexOf(k)])],
  rows.map(r=>[r.slot,...keys.map(k=>mapper(r.results[k],r))]))
const result=[
  '# 同一批历史在不同候选范围下的表现',
  '本表是封存首答后的检索与上下文诊断。仅前 10 的列对应这一次首答。其余各列在内存数据库里重新确认同一批发言，用实际 MemoryManager 检索并执行 ContextBuilder 组装，未调用答者。基准的 12 份请求逐项等同于首答请求。所有扩展方案均先选发言，再与标注比对。',
  '## 各阶段的证据损失',
  '“少选”计未入所选范围的标注发言。“组装损失”计已入选但没完整进入可发送请求的标注发言。暂停的整题计入损失，未用空请求代替成功发送。覆盖共 44 条标注、12 题。候选字符和 token 约数为 12 题合计，包含未能发出的请求。',
  table(['范围','候选数','候选证据','候选齐题','少选','组装损失','可发证据','可发齐题','暂停题','候选字符','估算 token'],modes.map(k=>summarize(k,totals[k]))),
  '前 10 命中 40 个来源会话中的 36 个。补入这 36 个会话的全部用户发言后，仍漏 q6 的 3 个会话和 q9 的 1 个会话，各有一条标注。这四个会话在前 10 完全没有记录。q11 的 s1t3 未获排名，且未被标注，故“全部排名”有 473 条，“原库”有 474 条。',
  '本批 44 条标注都在用户发言，Oracle 又已预选会话。因此只看用户消息能给出很高的覆盖上限。遇到助手曾经给出的承诺、推荐或解释，删除助手消息可能直接丢失答案。这里没有测出新答案的正确率。',
  '## 按题比较',
  '“整会话”保留前 10 并补齐其涉及的会话。“补用户”保留前 10，补入同会话中其余用户发言。“会话用户”只保留这些会话中的用户发言。“用户前10”按全排名选最靠前的十条用户发言。“全用户”和“原库”直接使用所有已确认的相应来源。',
  '### 候选命中数与可发命中数',
  '每格为候选命中数 → 组装后可发命中数。第一列附本题全部标注数。单一数字表示两阶段相同。暂停时可发数为 0。',
  table(['题 / 标注',...short],rows.map(r=>[r.slot+' / '+r.required.length,...modes.map(k=>{
    const m=r.results[k]
    return m.hits===m.preparedHits ? m.hits : m.hits+'→'+m.preparedHits
  })])),
  '### 历史用户原文字符数与估算 token',
  '每格为字符数 / token 约数。只统计原始作者为用户的历史正文，排除助手、日期、记忆编号、系统和当前问题。按 Unicode 码点计字符，每题除以 4 向上取整。这里是对英文输入量的粗估，模型计费和上下文门限均不采用这个约数。',
  detail(m=>m.candidateUserChars+' / '+m.userTokensApprox),
  '### 整份候选请求字符数与估算 token',
  '下表在同一口径下加入历史助手、系统、当前问题、发言者、日期与记忆编号。未计 JSON 外壳。此处统计组装前的代价，便于看到容量不足的原因。',
  detail(m=>m.candidateOverallChars+' / '+m.inputTokensApprox),
  '### 实际组装时的容量估计',
  '程序按序列化后的 UTF-8 字节加协议开销估算。窗口 65,536，预留 4,096，可用 61,440。普通推理达到 95% 即 58,368 时暂停。星号表示暂停。q2 扩展候选中出现 restricted，q9 的部分扩展出现 incomplete，两者都没有使已入选的标注发言单独丢失。发生整题暂停的各次组装均包含 capacity。',
  detail(m=>String(m.used)+(m.ready?'':'★')),
  '完整记录见 [coverage.json](coverage.json)，包括每种方案每题的候选、可发来源编号、两阶段缺项、容量和字符数。重建方法见 [复核步骤](../../../scripts/scenarios/longmem-fresh/README.md)。',
].join('\n\n')+'\n'
const path=join(root,'README.md')
if(process.argv[2]==='--save') writeFileSync(path,result,{flag:'wx'})
else assert.equal(readFileSync(path,'utf8'),result)
