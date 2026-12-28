import type { AppState, Conversation } from '../src/shared/api.ts'
import type { McpMarketView, McpOffer, McpRequest } from '../src/shared/mcp-market.ts'
import { isProject } from './view.ts'

export const researchNotice = '允许向上交所发送公开指数代码（如上证指数）、日期和收盘字段，向 GitHub 发送预设开源主题和排序条件，可读取结果中的公开仓库说明。网页检索可向 Exa（mcp.exa.ai）发送去敏后的公开关键词。选用本机 Codex 的执行者还可检索公开网页，只发送去敏后的公开关键词，计入 Codex 用量。以上查询不发送聊天记录或项目文件。'
export const weatherNotice = '允许天气工具向 Open-Meteo 发送待查城市或坐标。免费接口仅限非商业用途。'
export function projectAutoInstall(room: Conversation | undefined) {
  return !!room && isProject(room) && room.directInstall===true
}
export type McpDataPermission = 'weatherAccess' | 'researchAccess'
export function missingPermission(offer: McpOffer | undefined, grants: Partial<Pick<McpMarketView,McpDataPermission>>) {
  if (offer?.kind !== 'bundled') return
  if (!grants.weatherAccess && (offer.id==='open-meteo' || offer.id==='open-meteo-gfs')) {
    return {key:'weatherAccess', label:'天气'} as const
  }
  if (!grants.researchAccess && (offer.id==='market-index' || offer.id==='github-projects' || offer.id==='exa-web')) {
    return {key:'researchAccess', label:'调研'} as const
  }
}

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
  rows.sort((a,b)=>b.updatedAt-a.updatedAt)
  // Finished requests belong in the delivered task. Keep every matching
  // receipt there, without pushing the actual answer up under an old card.
  if (taskId) return rows
  const latest=rows[0]
  if (latest?.taskId && project?.tasks.some(task=>task.id===latest.taskId &&
    (task.status==='delivered' || task.managerReview?.state==='delivered'))) return []
  if (!latest || state.messages.some(m=>m.conversationId===chat.id && m.mine && !m.agentId && m.createdAt>latest.updatedAt)) return []
  return [latest]
}
