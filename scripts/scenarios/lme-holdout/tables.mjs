// Regenerate the Chinese report only from the pinned first run.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { writeNew } from '../../review/bridge.ts'
import { directory,arms,planPath } from './plan.ts'
import { variants,sum,readJson } from './retrieve.mjs'
import { digestFile } from './run.mjs'
import { coverage } from './coverage.mjs'
import { original } from './verify.mjs'

const reportPath=join(directory,original,'report.json')
const receipt=join(directory,original,'sealed.json')
assert.equal(digestFile(reportPath),'1ab699d757f6bf0e520e6f73cdb8d4ea218432e6c7097e667a8f118230f44aec')
const report=readJson(reportPath),plan=readJson(planPath)
assert.equal(report.sealSha256,digestFile(receipt))
assert.equal(report.planSha256,digestFile(planPath))
const data=coverage(), all=data.totals.all
const names={default:'默认前十',session:'补同会话用户发言',budget:'同上限扩 K',oneMore:'再加一条'}
const pct=n=>(n*100).toFixed(1)+'%'
const num=n=>n.toLocaleString('en-US')
const rows=(titles,values)=>['| '+titles.join(' | ')+' |','|'+titles.map(()=>'---').join('|')+'|',
  ...values.map(row=>'| '+row.join(' | ')+' |')].join('\n')
const list=values=>values.length?values.join('、'):'无'
const lines=[]
const push=(...xs)=>lines.push(...xs)
const totalTurns=sum(data.rows.map(r=>r.turns))
const totalSessions=sum(data.rows.map(r=>r.histories))
const headroom=sum(data.rows.map(r=>r.headroom))
assert.equal(headroom,all.session.inputChars-all.budget.inputChars)
assert(data.rows.every(r=>r.byArm.budget.inputChars<=r.byArm.session.inputChars &&
  r.byArm.oneMore.inputChars>=r.byArm.session.inputChars))
assert.equal(data.rows.filter(r=>r.byArm.default.full && !r.byArm.session.full).length,0)
assert.deepEqual(data.rows.filter(r=>!r.byArm.session.full).map(r=>r.number),[104,106])
assert.deepEqual(report.pairs[0].strict.gained,[442,97,111])
assert.deepEqual(report.pairs[0].strict.lost,[])
assert.equal(report.checkedRequests,36)
assert.equal(plan.live.length,12)
push('# LongMemEval 留出检验',
  '**24 道新题中，补入同会话用户发言把标注证据齐全的题数从 16 提到 22。同字数上限内直接扩大 K 得到 17。** 12 题真实请求盲答中，三组严格命中依次为默认 5、补用户 8、扩 K 5。提升集中在跨会话题。样本以用户发言为证据，尚不足以支持全量启用。',
  '## 真实请求与首答',
  rows(['策略','严格命中','严格且证据齐全','兼容格式且证据齐全','证据齐全','标注轮命中','UNKNOWN','请求字符总数'],
    arms.map(a=>{const r=report.byArm[a];return [names[a],r.strict+'/12',r.strictFull+'/12',r.matchedFull+'/12',r.full+'/12',
      r.hits+'/'+r.required,r.unknown,num(r.inputChars)]})),
  '三组都答对了 4 道单会话题。8 道跨会话题中，严格命中分别为 1、4、1。补用户相对默认新增 97、111、442 题，零退步。兼容格式另增第 73 题。扩 K 相对默认只在兼容格式下多通过第 73 题。第 92 题三组均答 5，参考包含天数单位与另一种计日方式，只计入兼容格式。',
  '每题有三个独立答者，各见一个版本。4 名答者分别在隔离上下文中处理 9 份文件，每种策略各 3 份，每人只接触同题一次。共 36 次真实产品请求，33 种报文。第 245 题三组输入相同，第 312 题两种扩展输入相同，均保留。模型传输在进程内由独立答者接管，没有调用外部服务。每个版本只有一次首答，不能剥离答者差异。没有重试或人工补分。',
  '## 全部 24 题的证据与开销',
  rows(['策略','证据齐全','完整标注轮','标注会话齐全','完整记忆轮','部分送达','未标注轮次占比','未标注字符占比','请求字符总数','每题均值'],
    variants.map(a=>{const t=all[a];return [names[a],t.full+'/24',t.hits+'/'+t.required,t.sessionFull+'/24',t.complete,
      t.partial,pct(t.unlabelledRatio),pct(t.unlabelledCharRatio),num(t.inputChars),num(Math.round(t.meanInputChars))]})),
  '每题按补用户的实际请求长度给扩 K 同一上限。只取原始排序的最长完整前缀，禁止拆条、跳过长条或跨题挪额度。18 题未用满，合计余 '+num(headroom)+' 字符，占上限 '+pct(headroom/all.session.inputChars)+'。敏感性检查在仍有候选的 20 题各多放一条，使每题字符数都至少达到补用户组的水平。标注轮多命中 1 条，齐全题数仍为 17。该组只做离线检验。',
  '补用户比默认增加 '+num(all.session.addedChars)+' 字符（+'+pct(all.session.inputChars/all.default.inputChars-1)+'）。新增 187 条完整发言，15 条有标注，172 条没有标注（'+pct(all.session.addedUnlabelledRatio)+'）。未标注发言占新增字符 '+pct(all.session.addedUnlabelledCharRatio)+'。扩 K 新增 50 条完整发言，其中 3 条有标注。未标注比例只作无关内容的代理，未标注轮也可能提供有用线索。',
  '字符按 Unicode 码点逐条统计，含记忆标识、日期、角色、系统提示与最终问题，不计 JSON 外壳。未标注比例只在完整记忆轮及其渲染字符上计算。部分送达计入实际输入开销，不获完整证据分。本批没有标注轮因上下文处理而丢失。',
  '### 按原始会话数量分层',
  rows(['题组','题数','默认齐全','补用户齐全','扩 K 齐全','再加一条齐全','补用户额外字符'],
    [['one','单会话'],['two','双会话'],['many','至少三次会话'],['blind','事先选定盲答'],['other','其余离线题']].map(([layer,label])=>{
      const t=data.totals[layer];return [label,t.default.questions,...variants.map(a=>t[a].full),num(t.session.inputChars-t.default.inputChars)]
    })),
  '两会话及以上的 16 题，默认齐全 8 题，补用户 14 题，扩 K 9 题。补用户相对默认新增 '+list(data.paired[0].gained)+' 题，没有退步。8 道单会话题默认已全部齐全，补用户仍增加 7,974 字符。本批更支持优先检验跨会话场景。',
  '### 两种标注口径',
  '逐轮采用 has_answer 标记。单独按 answer_session_ids 查看每个标注会话是否至少送达一轮。第 116 题仅有 3 个标注轮，但有 5 个标注会话，逐轮齐全与会话齐全结果可以不同。第 104 和 106 题补用户仍缺 s2t1，分别在完整排序第 19 和 43 位，前十没有触及各自的第二次会话。',
  '### 盲答逐题',
  '每格依次列首答、判定和已送达标注轮数。兼容指只有固定格式规则通过，缺证据说明至少缺一个标注轮。',
  rows(['原序号',...arms.map(a=>names[a])],report.rows.map(r=>[r.number,...arms.map(arm=>{
    const x=r.results[arm]
    const result=x.strict?'严格':x.matched?'兼容':'未过'
    return x.answer+' · '+result+(x.full?'':'，缺证据')+' · '+x.hits+'/'+x.required
  })])),
  '第 85 题两条标注均送达后依然收到 UNKNOWN。问的是上周，慢跑记录在周四回顾此前的周六，瑜伽也只给以往频率，没有明确给出目标周时长。第 104 题补用户答 5，与参考句中的计数一致，但缺一条标注，冻结的严格和兼容规则均未给分。以上观察不改变成绩。',
  '## 逐题检索',
  'sNtM 代表按实际时间排序的第 N 次会话中的第 M 轮。括号为默认完整排名，横线为没有正分候选。星号标记盲答子集。每组列完整标注命中数、实际请求字符、完整轮次中未标注比例。',
  rows(['原序号','会话数','标注轮及名次',...variants.map(a=>names[a])],data.rows.map(r=>[r.number+(r.blind?' *':''),r.histories,
    r.evidence.map(e=>e.key+'('+ (e.rank??'—') +')').join(' '),...variants.map(a=>{
      const t=r.byArm[a];return t.hits+'/'+r.evidence.length+' · '+num(t.inputChars)+' · '+pct(t.unlabelledRatio)
    })])),
  '### 默认前十与补入后缺失',
  rows(['原序号','默认返回顺序','补用户后仍缺','扩 K 后仍缺','扩 K 未用字符'],
    data.rows.map(r=>[r.number,r.top10.join(' '),list(r.byArm.session.missing),list(r.byArm.budget.missing),num(r.headroom)])),
  '## 样本与复核',
  '数据来自本地 [LongMemEval cleaned Oracle]('+plan.source.dataset+') 固定版本，500 题。排除历史 248 个问题、245 个题族、原生与干扰会话、重复的归一化发言及未来记录后，50 题满足独立性筛选。再排除前批标记的联系方式等内容、开放偏好题和本批筛选主题，留下 24 题。与此前 695 个会话标识、658 个整段文本和 7,457 个归一化发言零交叉。独立性仅针对项目已登记样本，不能证明模型训练未见过公开题。',
  '共 '+totalSessions+' 个原生会话、'+totalTurns+' 轮发言。16 道跨会话、6 道单会话用户、2 道单会话助手题，未覆盖知识更新、独立时间推理、偏好和拒答题型。49/52 标注轮来自用户。这里使用 Oracle 原生会话，未加入额外干扰，结果不能直接推广到全库。15 题启用内置向量，9 题回退到关键词检索。',
  '先锁定题号、评判和盲答分配，再冻结 96 份报文摘要。原生产品检索及上下文重建后，标注只用于统计。36 份首答全部封存后才读参考文本并评分。答者仅接触本组请求。复核在实际产品链路重建 96 份报文并于回答前中止，再用封存回复回放 36 次完整流程，全部一致。',
  '登记至实跑间，宿主 library.ts 文件摘要改变。该文件只用于确认内置检索配置，三组均不执行它。复核单独检查 k=5 和按余弦加权的设置，其余登记文件哈希逐项核对。原始登记和历史成绩均保留。',
  '[冻结计划](plan.json) · [报文摘要及名次](packets.json) · [检索统计](coverage.json) · [报文复核](packet-audit.json) · [首答封存](run-ZNm9vy/sealed.json) · [配对评分](run-ZNm9vy/report.json) · [重放说明](../../scripts/scenarios/lme-holdout/README.md)')
const markdown=lines.join('\n\n')+'\n'
const path=join(directory,'README.md')
if (process.argv[2]==='--save') writeNew(path,markdown)
else assert.equal(readFileSync(path,'utf8'),markdown)
console.log('report text verified',digestFile(path))
