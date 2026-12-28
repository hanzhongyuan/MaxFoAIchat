/** Device-local restrictions on an existing grant. No card or model grants access. */
export type CapabilityCheck = (actorId: string, key: string) => boolean
export interface CapabilityItem {
  id: string
  name: string
  description: string
  defaultOn: boolean
  requires?: string
}
export interface CapabilityGroup {
  id: string
  name: string
  items: CapabilityItem[]
}

/** Missing settings preserve the previously available features of each role. */
export function capabilityDefault(key: string, manager: boolean) {
  return !(manager && key === 'useTools')
}

export function requiredCapability(key: string): string | undefined {
  if (key === 'tool:find_skill') return 'skills'
  if (key === 'mcp:exa-web:web_search_exa') return 'tool:web_search'
  if (key === 'onlineSkills') return 'tool:find_skill'
  if (key === 'learn' || key.startsWith('skill:') || key.startsWith('featured:')) return 'skills'
  if (key.startsWith('tool:material_')) return 'materials'
  if (key === 'acquire' || /^(?:tool|mcp|local):/.test(key)) return 'useTools'
}

export function capabilityEnabled(overrides: Record<string,boolean> | undefined, manager: boolean, key: string): boolean {
  if (manager && !['delegate','useTools','acquire'].includes(key) &&
      !key.startsWith('mcp:') && !key.startsWith('tool:')) return false
  if (manager && (key==='tool:find_skill'||key==='tool:web_search'||key==='tool:read_selected_file'||key.startsWith('tool:material_'))) return false
  if (!manager && key==='delegate') return false
  if (key.startsWith('tool:') && key!=='tool:find_tool' && key!=='tool:find_skill' &&
      !capabilityEnabled(overrides,manager,'useTools')) return false
  if ((key === 'tool:find_skill' || key === 'onlineSkills') && !capabilityEnabled(overrides,manager,'useTools')) return false
  const parent = requiredCapability(key)
  if (parent && !capabilityEnabled(overrides,manager,parent)) return false
  return overrides?.[key] ?? capabilityDefault(key, manager)
}
