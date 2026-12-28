/** An explicit list, shared with the renderer. A generic UI flag must not
 * bypass refresh requirements on an unrelated project or account action. */
export const directoryActions=new Set(['create','agent.create','agent.copy','group.member','group.announce','archive'])

// No account transition, grant change, inference, or service call. The
// result of these lookups does not require rendering a full conversation.
export const localLookups=new Set([
  'prompt.history','mcp.list','mcp.market.list','skill.search','skill.get','knowledge.search',
  'featured.status','featured.cancel','system.list','system.history','system.version','system.detail',
])

// Use the existing validators and revision checks for edits. Return an
// up-to-date local projection without waiting for an unrelated cloud poll.
export const localEdits=new Set([
  'directory.cancel','prompt.save','outbox.edit','outbox.delete',
  'settings.save','settings.customize','model.save','model.assign','model.delete','agent.configure','agent.updateTemplate','agent.avatar','agent.capabilities.save',
  'system.save','system.reset','mcp.configure','mcp.market.settings',
  'skill.save','skill.copy','skill.archive','skill.rollback','skill.prune',
])
