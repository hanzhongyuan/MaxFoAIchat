import { ProjectService, scheduleOnHold, schedulePeriod, scheduleStatus, type ScheduleChange } from '../app/projects/index.ts'
import type { ProjectAutomation } from '../app/automation/index.ts'
import type { ConversationView } from '../cloud/chat/types.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Agent, Input, ScheduleView } from '../shared/api.ts'
import { choice, id, integer, string } from './config.ts'
import type { HostControl } from './control.ts'
import { UserError } from './http.ts'

type Room = Pick<ConversationView, 'id' | 'kind' | 'ownerId' | 'agentIds' | 'memberIds' | 'managerId'
  | 'asAgentId' | 'staleMemberIds' | 'parentId'>
interface Options {
  accountId: string
  automation: Pick<ProjectAutomation, 'command'>
  control: Pick<HostControl, 'authorize' | 'status'>
  rooms: { accountId: string, room: (id: string) => Room, state: { agents: Pick<Agent, 'id' | 'ownerId' | 'manager'>[] } }
  live: () => boolean
  now?: () => number
}

/** The desk drives discovery only after syncing its roster and control state.
 * No timer, unattended cloud worker or independent execution queue lives here. */
export class HostSchedules {
  readonly #options: Options
  readonly #projects: ProjectService
  readonly #now: () => number
  readonly #busy = new Set<string>()
  readonly #blocked = new Map<string, string>()

  constructor(store: Store, options: Options) {
    this.#options = options
    this.#now = options.now ?? Date.now
    this.#projects = new ProjectService(store, {
      now: this.#now,
      canSchedule: projectId => options.live() && options.control.status(projectId).canRun,
      canWork: (group, task) => task.assigneeId === options.accountId
        || this.#eligible(options.rooms.room(group.groupId), task.assigneeId),
    })
  }

  #room(key: string) {
    const { rooms, accountId } = this.#options
    const room = rooms.room(key)
    if (rooms.accountId !== accountId || room.ownerId !== accountId || room.asAgentId
      || !room.memberIds.includes(accountId) || !['project', 'task'].includes(room.kind)) {
      throw new UserError('仅项目群主可设置周期安排')
    }
    return room
  }

  #eligible(room: Room, agentId: string) {
    const { rooms, accountId } = this.#options
    return !room.staleMemberIds?.length && room.managerId !== agentId && room.agentIds.includes(agentId)
      && rooms.state.agents.some(a => a.id === agentId && a.ownerId === accountId && !a.manager)
  }

  #ready(key: string) {
    const { live, control } = this.#options
    if (!live() || !control.status(key).canRun) return false
    try {
      const room = this.#room(key)
      return !room.staleMemberIds?.length && (!room.parentId || !this.#room(room.parentId).staleMemberIds?.length)
    } catch { return false }
  }

  async command(action: string, input: Input) {
    const key = id(input.conversationId)
    const requestId = id(input.requestId)
    const room = this.#room(key)
    if (!action.startsWith('schedule.')) throw new UserError('未知的周期安排操作')
    const change: ScheduleChange = action === 'schedule.create' ? {
      action: 'create', requestId, spec: {
        title: string(input.title, 2000).trim(), assigneeId: id(input.assigneeId),
        cadence: choice(input.cadence, ['daily', 'weekly', 'monthly']),
        firstAt: integer(input.firstAt, 1, Date.UTC(9999, 0, 1) - 1), timeZone: string(input.timeZone, 128),
      },
    } : {
      action: choice(action.slice('schedule.'.length), ['pause', 'resume', 'stop']),
      scheduleId: id(input.scheduleId), requestId,
    }
    const checkRecipient = (current: Room) => {
      if (change.action !== 'create' && change.action !== 'resume') return
      const agent = change.action === 'create' ? change.spec.assigneeId : this.#projects.getGroup(key)
        .obligations.find(o => o.id === change.scheduleId)?.schedule?.spec.assigneeId
      if (!agent || !this.#eligible(current, agent)) throw new UserError('请选择本群内已授权的本人智能体')
    }
    checkRecipient(room)
    if (!this.#ready(key) || !await this.#options.control.authorize(key, 'dispatch') || !this.#ready(key)) {
      throw new UserError('请先核实本机项目调度资格')
    }
    checkRecipient(this.#room(key))
    const item = this.#projects.changeSchedule(key, this.#options.accountId, change)
    this.#blocked.delete(item.id)
    return { scheduleId: item.id }
  }

  #rows(key: string): ScheduleView[] {
    let room: Room
    try { room = this.#room(key) } catch { return [] }
    const group = this.#projects.getGroup(key)
    if (group.ownerId !== this.#options.accountId || !group.obligations.some(o => o.schedule)) return []
    const root = group.parentId ? this.#projects.getGroup(group.parentId) : group
    const pending = scheduleOnHold(group, root)
    return group.obligations.flatMap(item => {
      if (!item.schedule) return []
      const { issued, spec } = item.schedule
      const status = scheduleStatus(item)
      const reason = status !== 'active' ? undefined
        : group.status !== 'active' || root.status !== 'active' ? '项目未运行'
        : pending ? '项目目标待裁定，暂缓派工'
        : !this.#eligible(room, spec.assigneeId) ? '请重新核对执行者的群成员资格与授权' : undefined
      return [{ id: item.id, ...spec, status, issued, reason,
        nextAt: status === 'stopped' ? undefined : schedulePeriod(item.id, spec, issued).at }]
    })
  }

  view(key: string): ScheduleView[] {
    const rows = this.#rows(key)
    for (const row of rows) if (row.status === 'active') row.reason ??= this.#blocked.get(row.id)
    return rows
  }

  /** One stable project.plan command per occurrence. The normal project workflow
   * owns publication, admission, retries, approval, delivery and late receipts. */
  async tick(key: string): Promise<number> {
    if (this.#busy.has(key) || !this.#ready(key)) return 0
    this.#busy.add(key)
    let count = 0
    try {
      const through = this.#now()
      const due = this.#rows(key).filter(row => row.status === 'active' && !row.reason
        && row.nextAt !== undefined && row.nextAt <= through)
      if (!due.length || !await this.#options.control.authorize(key, 'dispatch')) return 0
      // Limit work per refresh. Rediscover every remaining gap next time,
      // sharing the window across schedules without skipping to the latest.
      while (due.length && count < 16 && this.#ready(key)) {
        const row = due.shift()!
        const period = schedulePeriod(row.id, row, row.issued)
        if (period.at > through || !this.#eligible(this.#room(key), row.assigneeId)) continue
        try {
          await this.#options.automation.command('project.plan', {
            conversationId: key, requestId: period.requestId, steps: [period.step],
          })
          this.#blocked.delete(row.id)
          count++
          row.issued++
          due.push(row)
        } catch {
          this.#blocked.set(row.id, '派工暂未完成，请核对调度资格和任务容量')
        }
      }
      return count
    } finally { this.#busy.delete(key) }
  }
}
