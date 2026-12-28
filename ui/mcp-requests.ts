import type { AppState, Conversation } from '../src/shared/api.ts'
import type { McpRequest } from '../src/shared/mcp-market.ts'
import { isProject } from './view.ts'

export function activeMcpRequest(row:McpRequest) {
  return row.status==='pending' || row.status==='searching' || row.status==='installing'
}

export function skillRequest(row:McpRequest) {
  const chosen=row.offers.find(o=>o.id===(row.selected ?? row.recommended))
  return chosen ? chosen.kind==='skill' : row.offers.length>0 && row.offers.every(o=>o.kind==='skill')
}

/** These are private controls in the owner's window. Keep them out of searchable and forwardable messages. */
export function visibleMcpRequests(state:AppState,chat:Conversation,taskId?:string):McpRequest[] {
  const {session,activeId,mcpRequests}=state
  if (!mcpRequests?.length || !session || session.locked || activeId!==chat.id || chat.asAgentId ||
      chat.viewerMembershipStale || chat.ownerId!==session.accountId || !chat.memberIds.includes(session.accountId) ||
      (!isProject(chat) && chat.kind!=='ai')) return []
  const project=state.projects.find(p=>p.conversationId===chat.id)
  const rows=mcpRequests.filter(row=>{
    if (row.conversationId!==chat.id || (taskId && row.taskId!==taskId) ||
        !chat.agentIds.includes(row.actorId) || !state.agents.some(a=>a.id===row.actorId && a.ownerId===session.accountId)) return false
    if (chat.kind==='ai') return !row.taskId && chat.memberIds.length===1 && chat.agentIds.length===1
    if (!project) return false
    const task=project.tasks.find(t=>t.id===row.taskId)
    if (row.taskId ? task?.assigneeId!==row.actorId : row.actorId!==chat.managerId) return false
    if (!activeMcpRequest(row)) return true
    const control=project.control
    return project.status==='active' && !project.progressPending && (!task || task.status==='running') &&
      (!control || (control.canRun && !control.paused && !control.pending && !control.transfer &&
        (!control.holderId || control.holderId===session.deviceId)))
  })
  const open=rows.filter(activeMcpRequest)
  if (open.length) return open.sort((a,b)=>(a.deadline??Infinity)-(b.deadline??Infinity) || a.createdAt-b.createdAt)
  const latest=rows.sort((a,b)=>b.updatedAt-a.updatedAt)[0]
  if (!latest || (!taskId && state.messages.some(m=>m.conversationId===chat.id && m.mine && !m.agentId && m.createdAt>latest.updatedAt))) return []
  return [latest]
}
