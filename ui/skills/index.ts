import type { AppState, SkillDetail, SkillView } from '../../src/shared/api.ts'
import type { FeaturedSkill, PublicSkillDetail } from '../../src/shared/featured.ts'
import { experienceModelLabel } from '../model-label.ts'

export type SkillText = Pick<FeaturedSkill,'name'|'description'|'instructions'|'sample'|'expected'>
export type SkillSeed = { item: FeaturedSkill | PublicSkillDetail, adapted?: SkillText }

export const sourceNames = { learned:'从经验生成', custom:'手动创建', copy:'副本' }

export function ownedAgents(state: AppState) {
  return state.agents.filter(agent => !agent.manager && agent.ownerId === state.session?.accountId)
}

export function availableScopes(state: AppState, agentId: string) {
  if (!state.session || !ownedAgents(state).some(agent => agent.id === agentId)) return []
  const self = state.session.accountId
  if (!state.online) return [{ id:self, title:'个人' }]
  const rooms = state.conversations.filter(room => {
    if (room.ownerId !== self || !room.agentIds.includes(agentId) || !['project','task'].includes(room.kind)) return false
    const project = state.projects.find(p => p.conversationId === room.id)
    return project?.control?.canRun !== false && project?.status !== 'closed'
  })
  return [{ id:self, title:'个人' }, ...rooms.map(room => ({ id:room.id, title:room.title }))]
}

export function scopeName(state: AppState, skill: SkillView) {
  const agent = state.agents.find(item => item.id === skill.agentId)?.name ?? '原智能体'
  const scope = skill.scopeId === state.session?.accountId ? '个人'
    : state.conversations.find(room => room.id === skill.scopeId)?.title ?? '原会话'
  return agent + ' · ' + scope
}

export type Change = 'copy' | 'trial' | 'archive' | 'rollback' | 'prune'
export type Revision = SkillDetail['history'][number]
export function confirmation(action: Change, skill: SkillDetail, target: Revision, state: AppState) {
  const version = 'v' + target.revision
  switch (action) {
    case 'copy':
      return { title:'复制技能', submit:'创建副本',
        impact:'副本沿用当前智能体和使用范围，需单独试跑。原技能和已启用版本保持不变。' }
    case 'trial': {
      const model = experienceModelLabel(state.settings?.model)
      const method = skill.tools.includes('text_stats')
        ? '使用本机文本统计工具检查固定样例。'
        : '将操作步骤和' + (skill.sample ? '试跑输入' : '固定样例') + '交给经验整理模型' +
          (model ? '“' + model + '”' : '') + '。预期输出仅用于核对。'
      const next = skill.status === '待复核' ? '新修订' : version
      return { title:'试跑并启用', submit:'确认试跑',
        impact:method + '通过后，后续任务可使用 ' + next + '。未通过时保留原来的选用状态。试跑不会增加成功案例。' }
    }
    case 'archive':
      return skill.archived
        ? { title:'恢复技能', submit:'确认恢复', impact:'恢复后，符合条件的已验证版本可再次用于后续任务。' }
        : { title:'归档技能', submit:'确认归档', impact:'此技能的所有版本都将退出后续任务的自动推荐。保留当前版本和引用，随时可以恢复。' }
    case 'rollback':
      return { title:'切换启用版本', submit:'确认切换',
        impact:'后续任务将改用 ' + version + '。已固定版本的任务沿用原版本，其他修订仍会保留。' }
    case 'prune':
      return { title:'清理旧版本', submit:'确认清理',
        impact:'永久删除 ' + version + ' 的正文，此后无法查看或重新启用该版。保留版本记录，其他版本不变。' }
  }
}
