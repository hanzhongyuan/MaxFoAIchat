import type { ToolPort } from '../harness/runtime/types.ts'
import type { ToolResult, ToolStatus } from '../harness/tools/types.ts'
import type { TaskFlowStatus } from '../shared/task-flow.ts'
import { toolName } from './role-detail.ts'
import { flowStep } from './task-flow.ts'

const states:Record<ToolStatus,TaskFlowStatus>={
  succeeded:'succeeded',approval:'waiting',pending:'waiting',blocked:'blocked',cancelled:'cancelled',
  failed:'failed',unknown:'interrupted',
}

function receipt(value:ToolResult,lookup:boolean) {
  const status=states[value.status]
  const retry=value.attempts>1?'，共尝试 '+value.attempts+' 次':''
  if(value.stopped)return {status:'cancelled' as const,note:'操作已停止，保留到达的回执'}
  if(value.status!=='succeeded'){
    const note=value.reason==='MCP_NETWORK_DENIED'?'未获得数据访问权限':
      value.status==='pending'||value.status==='approval'?'等待操作回执或授权':
      value.status==='unknown'?'尚无法核实操作结果':'本次未取得可用结果'
    return {status,note:note+retry}
  }
  if(lookup){
    if(Array.isArray(value.output))return {status,note:'找到 '+value.output.length+' 个可用候选'+retry}
    return {status,note:'查找结束，请结合工具管理员的回复核对适用范围'+retry}
  }
  return {status,note:'已把工具结果交回执行者'+retry}
}

/** Decorate the host port. Keep the harness's binding, retry and receipt
 * checks intact and never persist raw tool input/output in the diagram. */
export function traceTaskTools(tools:ToolPort):ToolPort {
  const names=new Map<string,string>()
  return {
    load:(ctx,ref)=>{
      const definition=tools.load(ctx,ref)
      names.set(ref,definition.name)
      return definition
    },
    execute:(ctx,call)=>{
      const name=names.get(call.ref)
      const lookup=name==='find_tool'&&typeof call.args.query==='string'
      const title=name==='find_tool'?(lookup?'查找可用工具':'加载工具定义'):toolName(name)||'调用已授权工具'
      return flowStep({kind:'tool',title},()=>tools.execute(ctx,call),value=>receipt(value,lookup))
    },
    approve:(...args)=>tools.approve(...args),
    inspect:(...args)=>tools.inspect(...args),
    reconcile:(...args)=>tools.reconcile(...args),
  }
}
