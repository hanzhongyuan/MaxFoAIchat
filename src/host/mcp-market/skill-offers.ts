import { featuredSkills } from '../../shared/featured-skills.ts'
import type { McpOffer } from '../../shared/mcp-market.ts'
import { digest } from '../config.ts'

/** Use the same content version as Featured.origin. Examples stay in the skill library. */
export const skillOffers: readonly McpOffer[] = Object.freeze(featuredSkills.map(item => {
  const offer: McpOffer = {
    id: 'skill-' + item.id, kind: 'skill', name: item.name, description: item.description,
    source: 'MaxFoAIchat 精选', version: digest(JSON.stringify(item)),
    tools: [item.id], keywords: [item.id, ...item.keywords], installable: true, automatic: true,
    permission: '保存文本技能。仅将步骤和虚构样例输入交给已授权的经验整理模型试跑，可能产生模型用量。',
    note: '试跑通过后在当前智能体和使用范围内启用，不安装程序或新增工具权限。',
  }
  Object.freeze(offer.tools)
  Object.freeze(offer.keywords)
  return Object.freeze(offer)
}))

/** Standalone Learning instances may not have a public directory session. */
export function localSkillOrigin(reference: string) {
  const offer = skillOffers.find(row => 'featured/' + row.tools[0] === reference)
  if (offer) return { source: offer.source, name: offer.name, version: offer.version }
}
