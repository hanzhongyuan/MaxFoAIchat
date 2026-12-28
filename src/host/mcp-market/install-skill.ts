import type { SkillDetail } from '../../shared/api.ts'
import { featuredSkills } from '../../shared/featured-skills.ts'
import type { McpInstalled } from '../../shared/mcp-market.ts'
import { digest } from '../config.ts'
import { UserError } from '../http.ts'
import type { Learning } from '../learning.ts'
import { skillOffers } from './skill-offers.ts'

function lookup(learning: Learning, id: string, actorId: string, scopeId: string) {
  const offer = skillOffers.find(row => row.id === id)
  const item = featuredSkills.find(row => 'skill-' + row.id === id)
  if (!offer || !item || digest(JSON.stringify(item)) !== offer.version) throw new UserError('精选技能不可用，请重新查找')
  if (!learning.allowsFeatured(actorId, scopeId, item.id)) throw new UserError('该智能体当前不可用此技能，请核对能力和执行权限')
  const actor = { agentId: actorId, scopeId }
  // Editing a skill keeps its attribution. Provenance alone cannot prove the installed text.
  const matches = (row: SkillDetail) => row.agentId === actorId && row.scopeId === scopeId
    && row.origin?.version === offer.version && row.origin.source === offer.source
    && row.name === item.name && row.description === item.description && row.instructions === item.instructions
    && row.sample === item.sample && row.expected === item.expected && !row.tools.length && !row.archived
  const rows = learning.skillsByOrigin(actor, offer.version)
  const existing = rows.find(row => matches(row) && row.status === '已启用' && row.revision === row.activeRevision)
  return { offer, item, actor, matches, rows, existing }
}

export function readySkill(learning: Learning, id: string, actorId: string, scopeId: string): boolean {
  try { return !!lookup(learning, id, actorId, scopeId).existing }
  catch { return false }
}

export async function installSkill(learning: Learning, id: string, actorId: string, scopeId: string,
  can: () => boolean, signal: AbortSignal): Promise<McpInstalled> {
  const check = () => {
    if (signal.aborted || !can()) throw new UserError('任务已结束或授权已变化，已停止安装技能')
  }
  check()
  const { offer, item, actor, matches, rows, existing } = lookup(learning, id, actorId, scopeId)
  const allowed = () => can() && learning.allowsFeatured(actorId, scopeId, item.id)
  const installedAt = Date.now()
  if (!existing) {
    let draft = rows.find(matches)
    if (!draft) {
      if (rows.length) throw new UserError('同一来源的技能已修改或归档，请在技能库中确认，不会覆盖现有版本')
      const { name, description, instructions, sample, expected } = item
      const saved = await learning.command('skill.save', {
        ...actor, name, description, instructions, sample, expected, reference: 'featured/' + item.id,
        requestId: digest(JSON.stringify(['skill-install/1', id, offer.version, actorId, scopeId])),
      })
      if (Array.isArray(saved) || !matches(saved)) throw new UserError('未能核对已保存的精选技能，请检查技能库')
      draft = saved
    }
    check()
    if (!draft.canTrial && draft.status !== '试跑中') {
      throw new UserError('技能已保留在技能库，未启用。' + (draft.trialHint ?? draft.status))
    }
    try {
      // A request ID is stable for saving, never for the trial. An interrupted
      // trial needs fresh evidence but must reuse the same draft.
      await learning.command('skill.trial', { id: draft.id, revision: draft.revision }, { can: allowed, signal })
    } catch {
      check()
      throw new UserError('技能试跑未完成，已保留草稿。请在技能库中检查权限和模型设置。')
    }
    check()
    if (!readySkill(learning, id, actorId, scopeId)) {
      throw new UserError('技能试跑未通过或未完成，已保留草稿。请在技能库中查看试跑结果。')
    }
  }
  return { offer: structuredClone(offer), actorId, enabled: true, installedAt, verifiedAt: Math.max(installedAt, Date.now()) }
}
