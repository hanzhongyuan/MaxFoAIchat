/** Public receipts only. Neither commands nor provider credentials travel to the renderer. */
export interface McpOffer {
  id: string
  name: string
  version: string
  description: string
  source: string
  permission: string
  tools: string[]
  keywords: string[]
  installable: boolean
  automatic: boolean
  kind: 'bundled' | 'registry' | 'skill'
  serverName?: string
  note?: string
}
export interface McpInstalled {
  offer: McpOffer
  actorId: string
  installedAt: number
  verifiedAt: number
  enabled: boolean
}
export interface McpSearch {
  query: string
  offers: McpOffer[]
  recommended?: string
  reason: string
  notice?: string
  keyword?: string
}
export type McpRequestState = 'searching' | 'pending' | 'installing' | 'installed' | 'rejected' | 'failed' | 'cancelled' | 'unavailable'
export interface McpRequest extends McpSearch {
  id: string
  conversationId: string
  actorId: string
  actorName: string
  taskId?: string
  createdAt: number
  updatedAt: number
  deadline?: number
  autoInstall?: boolean
  status: McpRequestState
  selected?: string
  decision?: 'manual' | 'timeout' | 'scope'
  message?: string
}
export interface McpMarketView {
  available: McpOffer[]
  installed: McpInstalled[]
  requests: McpRequest[]
  automatic: boolean
  onlineSearch: boolean
  weatherAccess: boolean
  /** Independent of marketplace lookups, installation and weather. Absent on older clients. */
  researchAccess?: boolean
}
export const mcpWaitMs = 10 * 60 * 1000
/**
 * mcp.market.list {} -> McpMarketView
 * mcp.market.search {query, actorId?} -> McpSearch
 * mcp.market.install {id,actorId} -> McpInstalled
 * mcp.market.change {id,actorId,action:'enable'|'disable'|'remove'|'refresh'} -> void
 * mcp.market.respond {id,accept:boolean,offerId?:string,weatherAccess?:true,researchAccess?:true,always?:true} -> McpRequest
 * mcp.market.scope {conversationId,allow:boolean} -> void
 * mcp.market.settings {automatic:boolean,onlineSearch:boolean,weatherAccess:boolean,researchAccess?:boolean} -> void
 */
