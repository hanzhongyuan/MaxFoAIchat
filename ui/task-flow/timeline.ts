import type { TaskFlowKind, TaskFlowNode, TaskFlowStatus } from '../../src/shared/task-flow.ts'
import { coreAgents } from '../../src/shared/system-agents.ts'

export const kindLabel:Record<TaskFlowKind,string>={
  request:'消息',assignment:'派工',run:'执行',context:'上下文',model:'模型',tool:'工具',network:'联网',
  review:'审核',delivery:'交付',memory:'检索',wait:'等待',result:'结果',local:'本机',retry:'重试',
}
export const statusLabel:Record<TaskFlowStatus,string>={
  running:'进行中',succeeded:'已完成',failed:'失败',interrupted:'已中断',cancelled:'已停止',
  waiting:'待处理',revising:'退回修改',blocked:'受阻',skipped:'已跳过',
}
const effortNames:Record<string,string>={default:'服务默认',low:'低',medium:'中',high:'高',xhigh:'很高',ultra:'超高'}
const stamp=new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',
  second:'2-digit',hourCycle:'h23',fractionalSecondDigits:3})
export const time=(at:number)=>stamp.format(at)
export function elapsed(ms:number|undefined){
  if(ms===undefined)return '未知'
  if(ms<1000)return Math.max(0,Math.round(ms))+' 毫秒'
  if(ms<60_000)return (ms/1000).toFixed(ms<10_000?2:1)+' 秒'
  if(ms<3600_000)return Math.floor(ms/60_000)+' 分 '+Math.floor(ms/1000)%60+' 秒'
  return Math.floor(ms/3600_000)+' 时 '+Math.floor(ms/60_000)%60+' 分'
}
export function modelLabel(node:TaskFlowNode){
  if(!node.model)return ''
  const name=node.model==='codex-default'?'本机 Codex 默认模型':node.model
  return name+(node.effort?' · 推理强度 '+(effortNames[node.effort]??node.effort):'')
}
export function attribution(node:TaskFlowNode){
  return node.actor||node.role&&coreAgents[node.role]?.name||kindLabel[node.kind]
}
export interface Branch {
  node:TaskFlowNode
  depth:number
  children:Branch[]
  parent?:Branch
}
export function branches(nodes:TaskFlowNode[]){
  const map=new Map<string,Branch>()
  const roots:Branch[]=[]
  for(const node of nodes)map.set(node.id,{node,depth:0,children:[]})
  // A long history can start halfway through a running branch.
  for(const branch of map.values()){
    const parent=branch.node.parentId?map.get(branch.node.parentId):undefined
    if(parent&&parent!==branch&&parent.node.startedAt<=branch.node.startedAt){
      branch.parent=parent
      parent.children.push(branch)
    }else roots.push(branch)
  }
  const all:Branch[]=[]
  function visit(row:Branch,depth:number){
    row.depth=depth
    all.push(row)
    for(const child of row.children)visit(child,depth+1)
  }
  for(const row of roots)visit(row,0)
  return {all,map}
}
export function visibleBranches(all:Branch[],closed:Set<string>){
  const rows:Branch[]=[]
  let skip=Infinity
  for(const row of all){
    if(row.depth>skip)continue
    rows.push(row)
    skip=closed.has(row.node.id)?row.depth:Infinity
  }
  return rows
}
export function duration(node:TaskFlowNode,now:number){
  const end=node.endedAt??(node.status==='running'?now:undefined)
  return end===undefined?undefined:Math.max(0,end-node.startedAt)
}
// Measure wall-clock coverage. Simultaneous reads and nested substeps must
// never inflate a task's elapsed time or its model time.
export function coverage(rows:TaskFlowNode[],now:number){
  let covered=0, cursor=0
  for(const node of rows.toSorted((a,b)=>a.startedAt-b.startedAt)){
    const end=node.startedAt+(duration(node,now)??0)
    covered+=Math.max(0,end-Math.max(node.startedAt,cursor))
    cursor=Math.max(cursor,end)
  }
  return covered
}
function slowest(nodes:TaskFlowNode[],now:number){
  return nodes.reduce<TaskFlowNode|undefined>((max,node)=>
    (duration(node,now)??-1)>(max?duration(max,now)??-1:-1)?node:max,undefined)
}
export function timeline(nodes:TaskFlowNode[],now:number){
  const models=nodes.filter(n=>n.kind==='model'&&!!n.role)
  const requests=nodes.filter(n=>n.kind==='network')
  const tools=nodes.filter(n=>n.kind==='tool')
  const first=nodes.reduce((earliest,n)=>Math.min(earliest,n.startedAt),nodes[0]?.startedAt??now)
  const last=nodes.reduce((latest,n)=>Math.max(latest,n.startedAt+(duration(n,now)??0)),first)
  const total=last-first
  const modelMs=coverage(models,now)
  const longest=slowest(models,now)
  // These phases are INSIDE model invocations. A retry milestone on a task
  // (e.g. the group manager returning a draft) is not a model reconnect.
  const ids=new Set(models.map(n=>n.id))
  const phases=nodes.filter(n=>n.parentId&&ids.has(n.parentId)&&!n.instant&&duration(n,now)!==undefined)
  const breakdown=([['retry','等待模型重连'],['result','等待 Codex 退出并核对回复']] as const).flatMap(([kind,label])=>{
    const spans=phases.filter(n=>n.kind===kind)
    const target=slowest(spans,now)
    return target?[{kind,label,target,ms:coverage(spans,now)}]:[]
  })
  return {first,total,models,requests,tools,longest,modelMs,networkMs:coverage(requests,now),breakdown}
}
