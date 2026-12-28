import { isDeepStrictEqual } from 'node:util'
import type { Session } from '../auth/index.ts'
import { releasedForClose } from '../control/effects.ts'
import { blocked, context, isOwner, revision, sum, writer, type Context as Control } from '../control/state.ts'
import { collaboration, listCollaborations } from './collaboration.ts'
import { getAgent } from './contacts.ts'
import { currentMember, load, type Room } from './rooms.ts'
import { closedProjects, closedTaskGroups } from './scope.ts'
import { indexed, reject, type Context } from './shared.ts'
import type { ProjectGrants } from './types.ts'

type Manifest = Pick<ProjectGrants, 'groupIds' | 'grants' | 'released'>

function manifest(ctx: Context, control: Control): Manifest {
  const { store, now, self } = ctx
  const projectId = control.domain.id
  const groups = new Map<string, Room>()
  for (const id of indexed(store, 'rooms', self.accountId)) {
    const room = load(store, id, now)
    if (!room || room.kind !== 'task' || room.parentId !== projectId) continue
    const seat = room.members.find(m => m.accountId === self.accountId)
    if (room.ownerId !== self.accountId || !seat || seat.asAgentId || !currentMember(store, room, seat)) {
      reject('CHAT_FORBIDDEN')
    }
    groups.set(id, room)
  }
  const grants: ProjectGrants['grants'] = []
  for (const grant of listCollaborations(ctx)) {
    const room = groups.get(grant.conversationId)
    if (!room || grant.requesterId !== self.accountId || grant.ownerId === self.accountId ||
        (grant.status !== 'active' && grant.status !== 'pending')) continue
    const agent = getAgent(store, grant.agentId)
    grants.push({
      id: grant.id, conversationId: room.id, groupName: room.title, taskId: grant.taskId,
      agentName: agent ? agent.ownerName + '的' + agent.name : grant.agentId,
      status: grant.status, duration: grant.duration, revision: sum([grant, room.revision]),
    })
  }
  // Keep the original release references in the receipt even if a result
  // arrives before the client learns that closure succeeded.
  const groupIds = [...groups.keys()].sort()
  const released = [projectId, ...groupIds].flatMap(groupId => {
    const scope = groupId === projectId ? control : context(store, { projectId: groupId }, ctx.session, now)
    return releasedForClose(scope).map(item => ({ groupId, ...item }))
  })
  return { groupIds, grants: grants.sort((a, b) => a.id.localeCompare(b.id)), released }
}

/** The lease, audience, terms, and every revocation share handleControl's
 * transaction. The receipt is also the barrier against a concurrent request
 * or a new task group appearing after the last read. No work runs here. */
export function projectGrants(control: Control, session: Session, revoke: boolean): ProjectGrants {
  if (!isOwner(control) || control.domain.kind !== 'project' || control.domain.parentId) reject('CHAT_FORBIDDEN')
  const { store, input, now, notice } = control
  const { ownerId, id: projectId, fence, revision: controlRevision } = control.domain
  const ctx: Context = { store, session, input, now, notify: notice,
    self: { accountId: session.accountId, username: session.username } }
  if (revoke) {
    writer(control)
    revision(control)
    if (blocked(control)) reject('CHAT_PROJECT_BLOCKED')
  }
  const prior = store.get<Manifest>(closedProjects, projectId)
  const current = prior ?? manifest(ctx, control)
  if (revoke) {
    if (!isDeepStrictEqual(input.expected, current)) reject('CHAT_GRANT_STALE')
    if (!prior) {
      for (const grant of current.grants) {
        const ended = collaboration({ ...ctx, input: { id: grant.id } }, 'chat.revoke')
        if (ended.status !== 'revoked') reject('CHAT_GRANT_STALE')
      }
      store.set(closedProjects, projectId, current)
      for (const id of current.groupIds) store.set(closedTaskGroups, id, projectId)
      ctx.notify.add(ownerId)
    }
  }
  return { projectId, ownerId, fence, controlRevision, closed: revoke || !!prior, ...current }
}
