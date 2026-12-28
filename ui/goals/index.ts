import { computed, ref } from 'vue'
import type { Conversation, Input, Message, ProjectView, TaskView } from '../../src/shared/api.ts'
import { useDesk } from '../desk.ts'
import { errorText, operationId } from '../host.ts'
import { nameFor } from '../view.ts'

export interface DecisionProps { chat: Conversation, project: ProjectView, writable: boolean, history?: Message[] }
type Action = 'grantGoalEditor'|'proposeGoal'|'decideGoal'|'reportRisk'|'openDispute'|'reviewDispute'|'resolveDispute'

export function useDecision(props: DecisionProps) {
  const { state, command, notify, me } = useDesk()
  const error = ref('')
  const busy = ref(false)
  const op = operationId()
  const name = (id: string) => props.chat.members?.find(p=>p.accountId===id)?.username ?? nameFor(state.value,id)
  const others = computed(()=>props.chat.memberIds.filter(id=>id!==props.chat.ownerId &&
    (!props.chat.members || props.chat.members.some(member=>member.accountId===id && !member.asAgentId))))
  const messages = computed(()=>(props.history ?? state.value.messages).filter(m=>m.conversationId===props.chat.id &&
    others.value.includes(m.senderId) && m.status==='sent' && m.seq>0 && !m.agentId &&
    !m.assigneeId && !m.attachment && !m.role && !m.forwarded && m.text.trim() && m.text.length<=16000).reverse())
  async function submit(action:Action, fields:Input, notice:string, after?:(reply:unknown)=>void) {
    if (busy.value || !props.writable || props.chat.ownerId!==me || props.chat.asAgentId ||
        props.project.conversationId!==props.chat.id) return false
    const input={conversationId:props.chat.id,...fields}
    error.value=''
    busy.value=true
    try {
      const reply=await command('project.'+action,{...input,requestId:op.for([action,input])})
      op.clear()
      notify(notice)
      after?.(reply)
      return true
    } catch(e) { error.value=errorText(e); return false }
    finally { busy.value=false }
  }
  return { name, others, messages, submit, error, busy }
}

/** Affected work includes later steps relying on any of the selected tasks. */
export function affectedWork(tasks:TaskView[], proposals:NonNullable<ProjectView['goals']>) {
  const ids=new Set(proposals.flatMap(p=>p.affected ?? []))
  const all=proposals.some(p=>!p.affected)
  if (!all) {
    const downstream=new Map<string,string[]>()
    for (const t of tasks) for (const id of t.dependsOn) {
      if (!downstream.has(id)) downstream.set(id,[])
      downstream.get(id)!.push(t.id)
    }
    for (const id of ids) for (const next of downstream.get(id) ?? []) ids.add(next)
  }
  return tasks.filter(t=>t.status!=='cancelled' && (all || ids.has(t.id)))
}
