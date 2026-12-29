import assert from 'node:assert/strict'
import test from 'node:test'
import type { TaskFlowNode } from '../src/shared/task-flow.ts'
import { timeline } from '../ui/task-flow/timeline.ts'

const row=(id:string,kind:TaskFlowNode['kind'],startedAt:number,endedAt?:number,parentId?:string):TaskFlowNode=>
  ({id,kind,title:id,startedAt,endedAt,parentId,status:endedAt===undefined?'running':'succeeded'})

test('流程时间 · 两次并行模型的同类时段取并集，子步骤、返工和计时丢失不叠加',()=>{
  const nodes:TaskFlowNode[]=[
    {...row('b','model',150,500),role:'chat'},
    row('seal','result',450,500,'b'),
    row('second','retry',230,360,'b'),
    row('nested','model',210,230,'a'),
    row('first','retry',200,260,'a'),
    {...row('lost','retry',100,undefined,'a'),status:'interrupted'},
    {...row('redo','retry',501,501),instant:true},
    {...row('a','model',100,400),role:'chat'},
  ]
  const report=timeline(nodes,900)
  assert.equal(report.first,100)
  assert.equal(report.total,401)
  assert.equal(report.models.length,2)
  assert.equal(report.modelMs,400)
  assert.deepEqual(report.breakdown.map(p=>[p.kind,p.target.id,p.ms]),[['retry','second',160],['result','seal',50]])
  assert.equal(nodes[0].id,'b')
})

test('流程时间 · 运行中的重连随时钟更新，未关联的记录不计入模型用时',()=>{
  const nodes:TaskFlowNode[]=[
    {...row('m','model',100),role:'chat'},
    row('live','retry',190,undefined,'m'),
    row('other','retry',110,undefined,'gone'),
    {...row('done','result',140,140,'m'),instant:true},
  ]
  assert.deepEqual(timeline(nodes,200).breakdown.map(p=>p.ms),[10])
  assert.equal(timeline(nodes,300).breakdown[0].ms,110)
  assert.equal(timeline([],300).total,0)
})
