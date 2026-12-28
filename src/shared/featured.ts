/** A reviewable prompt recipe. Saving it does not grant tools or start a trial. */
export interface FeaturedSkill {
  id: string
  name: string
  description: string
  instructions: string
  sample: string
  expected: string
  keywords: string[]
}

/** Only the display link is exposed. Source files are read from pinned Git trees by the host. */
export interface PublicSkill {
  id: string
  name: string
  source: string
  url: string
  version: string
  description: string
}
export interface PublicSkillPage {
  items: PublicSkill[]
  sources: string[]
  unavailable: string[]
  cached: boolean
  more: boolean
}
export interface PublicSkillDetail extends PublicSkill {
  body: string
  dependencies: string[]
  license?: string
  reference?: string
}
export interface SkillOrigin {
  source: string
  name: string
  version: string
  url?: string
  license?: string
}
export interface FeaturedTool {
  id: string
  name: string
  description: string
  example: Record<string, string | number | boolean>
  fields: {key:string,label:string,type:'text'|'line'|'number'|'format'|'boolean',required?:boolean}[]
}
