import { inject, type InjectionKey, type Ref, type ComputedRef } from 'vue'
import type { AppState, Command, Input } from '../src/shared/api.ts'
import type { Notice, Page, Section } from './host.ts'
import type { CreateType } from './view.ts'
import type { Drafts } from './drafts.ts'
import type { McpDataPermission } from './mcp-requests.ts'

export interface DirectoryJob {
  action:'agent.create'|'agent.copy'|'group.member'|'create'
  input:Input
  label:string
  success:string
  key:string
}

export interface Desk {
  state: ComputedRef<AppState>
  me: string
  command: Command
  notify: Notice
  page: Ref<Page>
  archive: Ref<boolean>
  detail: Ref<boolean>
  drafts: Drafts
  go(page: Page): void
  settings(section: Section, permission?: McpDataPermission): void
  open(id: string, taskId?: string): Promise<boolean>
  create(kind: CreateType, parentId?: string): void
  searchFriend(username: string): void
  inbox(which:'pending'|'outbox'): void
  created(): void
  directoryJob?(job:DirectoryJob):boolean
  createChat?(input:Input):boolean
}
export const key: InjectionKey<Desk> = Symbol('desk')
export function useDesk() {
  const desk = inject(key)
  if (!desk) throw new Error('协作台未初始化')
  return desk
}
