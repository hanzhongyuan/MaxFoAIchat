import type { Store } from '../../kernel/store/index.ts'
import type { ProjectGroup } from '../projects/index.ts'
import type { Channel } from './contracts.ts'

// Only explicit, group-wide questions are read operations. A quoted question,
// named task, change of scope or mixed request goes through normal clarification.
export function progressQuestion(text: string) {
  const addressed = /^\s*[@＠](?:AI\s*)?管理员[，,：:、\s]*(.+?)\s*$/iu.exec(text)
  if (!addressed) return false
  const parts = addressed[1].replace(/\s+/gu, '').replace(/[？?!！。]+$/u, '')
    .split(/[，,。？?、；;]+|以及|和/u)
  return parts.length <= 2 && parts.every(part => {
    const body = part.replace(/^(?:请问|请|麻烦|帮我)?(?:汇报|报告|说|看|查|同步|介绍|告诉我)?(?:一下)?/u, '')
      .replace(/^(?:现在|目前|当前|最新|本群|群里|本项目|这个项目|项目|的){0,4}/u, '')
    return /^(?:工作|任务|项目)?(?:进展|进度|分工|状态)(?:如何|怎样|怎么样|到哪了|到哪里了|是什么|呢)?$/u.test(body) ||
      /^(?:工作|任务)?(?:由谁|谁来|谁在|谁)负责(?:呢|的)?$|^负责人(?:是|有)(?:谁|哪些人)$/u.test(body) ||
      /^(?:工作|任务)?(?:做到|进展到|进行到)哪(?:一?步|里|儿)?了$/u.test(body)
  })
}

const stages = {
  assigned: '已派发', resumed: '已恢复', paused: '已暂停', awaitingReply: '待补充', submitted: '待验收',
  accepted: '已验收', delivered: '已交付',
}
export type PublicStage = keyof typeof stages
interface PublicRow { seq: number, stage: PublicStage, assignee: string }
const bucket = (channel: Channel) => 'app.automation.public-progress.' + channel.progressScope

/** Capture only the facts in this outgoing notice, before awaiting delivery.
 * No task title, file, draft, private pause or unpublished status is stored.
 * Late receipts must not replace a more recent public status. */
export function publicUpdate(store: Store, channel: Channel, group: ProjectGroup,
  taskIds: string[], stage: PublicStage, worker?: string) {
  const key = bucket(channel)
  const seq = group.events.at(-1)?.seq ?? 0
  const ids = new Set(taskIds)
  const rows = group.tasks.filter(t => ids.has(t.id) && !t.partner && channel.agents.includes(t.assigneeId))
    .map(t => ({ id: t.id, assignee: t.assigneeId }))
  return () => store.transaction(() => {
    for (const { id, assignee } of rows) {
      const old = store.get<PublicRow>(key, id)
      // Only a public assignment or a worker's own submission establishes who
      // is responsible. A receipt alone cannot expose a new assignee.
      if (stage !== 'assigned' && worker !== assignee && old?.assignee !== assignee) continue
      if (old && old.seq >= seq) continue
      store.set<PublicRow>(key, id, { seq, stage, assignee })
    }
  })
}

export function progressSummary(store: Store, channel: Channel, group: ProjectGroup) {
  const rows = store.entries<PublicRow>(bucket(channel)).map(([, row]) => row)
    .filter(row => channel.agents.includes(row.assignee))
  if (!rows.length) return '本群暂时没有可核实的公开分工或进度记录。如已有计划，请群主在本群确认。'
  const counts = new Map<string, number>()
  const byAgent = new Map<string, { count: number, states: Map<string, number> }>()
  for (const row of rows) {
    const label = stages[row.stage]
    counts.set(label, (counts.get(label) ?? 0) + 1)
    const worker = byAgent.get(row.assignee) ?? { count: 0, states: new Map<string, number>() }
    worker.count++
    worker.states.set(label, (worker.states.get(label) ?? 0) + 1)
    byAgent.set(row.assignee, worker)
  }
  const status = [...counts].map(([label, n]) => label + ' ' + n + ' 项').join('，')
  const workers = [...byAgent].slice(0, 10).map(([id, { count, states }]) => {
    const name = group.members.find(m => m.id === id)?.name
    const unambiguous = name && /^[\p{L}\p{N}_-]{1,30}$/u.test(name) &&
      !/^(?:群主|管理员|所有人|全体成员)$/u.test(name) && group.members.filter(m => m.name === name).length === 1
    const detail = [...states].map(([label, n]) => states.size === 1 ? label : label + ' ' + n).join('、')
    return (unambiguous ? name : '群内执行者（请核对分工）') + ' ' + count + ' 项' +
      (byAgent.size === 1 ? '' : '（' + detail + '）')
  })
  return '按本群已确认的公开记录，共 ' + rows.length + ' 项工作。' + status + '。\n' +
    '公开分工为 ' + workers.join('，') + (byAgent.size > 10 ? '，另有 ' + (byAgent.size - 10) + ' 位执行者' : '') + '。'
}
