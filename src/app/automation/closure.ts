import type { ProjectGrants } from '../../cloud/chat/types.ts'
import type { CloseItem, ProjectGroup } from '../projects/index.ts'
import { check, hash } from './contracts.ts'

/** A collaboration may have no local task yet. Its complete terms and the
 * audience revision must still match when the owner confirms closure. */
export function grantItems(snapshot: ProjectGrants, projectId: string, ownerId: string,
  groups: ProjectGroup[]): CloseItem[] {
  const children = groups.filter(g => g.parentId === projectId && g.ownerId === ownerId).map(g => g.groupId).sort()
  check(snapshot.projectId === projectId && snapshot.ownerId === ownerId &&
    hash(snapshot.groupIds) === hash(children), '项目小群清单有变化，请同步后再核对')
  const ids = new Set<string>()
  const rooms = new Map(groups.filter(g => g.parentId === projectId).map(g => [g.groupId, g]))
  return snapshot.grants.map(g => {
    const room = rooms.get(g.conversationId)
    check(room && room.ownerId === ownerId && g.id && !ids.has(g.id) && /^[a-f0-9]{64}$/.test(g.revision) &&
      (g.status === 'active' || g.status === 'pending'), '请核对小群协作授权')
    ids.add(g.id)
    const state = g.status === 'pending' ? '待批准' : '已生效'
    const term = g.duration === 'longTerm' ? '长期协作' : '单次协作'
    const invite = room.invitations.find(i => i.id === g.id && i.taskId === g.taskId)
    const revision = invite ? hash([g.revision, invite]) : g.revision
    return { groupId: g.conversationId, id: g.id, kind: 'grant', revision, action: 'revoke',
      label: g.groupName + ' · ' + g.agentName + ' · ' + g.taskId + '（' + term + '，' + state + '）' }
  })
}

export function confirmedItems(value: unknown, grants: CloseItem[], revoked: boolean): CloseItem[] {
  const items = value ?? []
  check(Array.isArray(items) && items.every(i => i && typeof i === 'object'), '请确认结项清单')
  // A lost response can be retried with its original list or a new one that
  // no longer shows the revoked grants. Only the cloud receipt can supply them.
  if (revoked && !items.some(i => i.kind === 'grant' && grants.some(g => g.id === i.id))) return [...items, ...grants]
  return items
}

export function releasedItems(snapshot: ProjectGrants): CloseItem[] {
  const rooms = new Set([snapshot.projectId, ...snapshot.groupIds])
  return snapshot.released.map(({ groupId, decisionId, revision }) => {
    check(rooms.has(groupId) && decisionId && /^[a-f0-9]{64}$/.test(revision), '请核对项目未决外发清单')
    return { groupId, id: 'effect:' + decisionId, kind: 'external', revision, action: 'reconcile',
      label: '外发已放行，回执待核对 · ' + revision.slice(0, 10) }
  })
}
