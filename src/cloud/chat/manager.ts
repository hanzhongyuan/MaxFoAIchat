import type { Session } from '../auth/index.ts'
import { context, frozen, leaseValid, revision, same, writer, type Context as Control } from '../control/state.ts'
import { getAgent } from './contacts.ts'
import { createManagerCard, load, owner, persist, type Room } from './rooms.ts'
import { closedProjects, closedTaskGroups } from './scope.ts'
import { number, reject, text, type Context } from './shared.ts'

const fields = new Set(['projectId', 'conversationId', 'membershipId', 'revision', 'expectedManagerId',
  'expectedManagerGeneration', 'expectedRevision', 'fence', 'confirmed', 'requestId', 'signature'])
const retired = 'chat.retiredManagers'
interface Retired { roomId: string, ownerId: string, roleId: string, generation: number }

/** One scheduling lease covers the root and every task group. A task may
 * independently be paused, but does not require its own scheduling lease. */
function checkScope(ctx: Context, room: Room, root: Control) {
  const { domain } = root
  if (domain.kind !== 'project' || domain.parentId || room.ownerId !== domain.ownerId ||
      ctx.self.accountId !== domain.ownerId ||
      !(room.kind === 'project' && room.id === domain.id && !room.parentId ||
        room.kind === 'task' && room.parentId === domain.id)) reject('CHAT_FORBIDDEN')
  if (frozen(domain)) reject('CHAT_PROJECT_BLOCKED')
  if (room.kind === 'task') {
    const parent = load(ctx.store, domain.id, ctx.now)
    const seat = parent?.members.find(m => m.membershipId === root.self.membershipId)
    if (!seat || seat.accountId !== ctx.self.accountId || seat.asAgentId || seat.collaborationId) reject('CHAT_FORBIDDEN')
    const task = context(ctx.store, { projectId: room.id }, ctx.session, ctx.now).domain
    if (frozen(task)) reject('CHAT_PROJECT_BLOCKED')
  }
}

/** Only for a new message. A completed receipt may be read on a different
 * device. Before the first acquisition there is no scheduling holder yet. */
export function checkManagerSender(ctx: Context, room: Room) {
  try {
    const root = context(ctx.store, { projectId: room.parentId ?? room.id }, ctx.session, ctx.now)
    checkScope(ctx, room, root)
    if (root.domain.fence && (!same(root.domain.holder, root.self) || !leaseValid(root))) reject('CHAT_LEASE_STALE')
  } catch (error) {
    if (error instanceof Error && error.message === 'CONTROL_FORBIDDEN') reject('CHAT_FORBIDDEN')
    throw error
  }
}

/** A queued message may have no corresponding entry in visible chat history.
 * Only the owner can check that its sender was appointed to this exact room. */
export function isRetiredManager(ctx: Context) {
  const { room, viewer } = owner(ctx)
  if (viewer.asAgentId || viewer.collaborationId || viewer.membershipId !== ctx.input.membershipId ||
      room.revision !== ctx.input.revision || !room.managerId) reject('CHAT_FORBIDDEN')
  const agentId = text(ctx.input.agentId)
  const former = ctx.store.get<Retired>(retired, agentId)
  return { valid: !!former && agentId !== room.managerId && !room.agentIds.includes(agentId) &&
    former.roomId === room.id && former.ownerId === room.ownerId && former.roleId === room.managerRoleId &&
    former.generation < (room.managerGeneration ?? 1) }
}

/** Executed inside the signed root project's control transaction, including its
 * request receipt. The caller cannot nominate a business agent or a third party. */
export function rebuildManager(control: Control, session: Session) {
  const { store, input, now, domain, notice } = control
  if (Object.keys(input).some(k => !fields.has(k)) || input.confirmed !== true) reject('CHAT_FORBIDDEN')
  writer(control)
  revision(control)

  const self = { accountId: session.accountId, username: session.username }
  const ctx: Context = { store, input, session, now, self, notify: notice }
  const { room, viewer } = owner(ctx)
  if (viewer.asAgentId || viewer.collaborationId || viewer.membershipId !== input.membershipId ||
      room.revision !== input.revision) reject('CHAT_FORBIDDEN')
  checkScope(ctx, room, control)
  if (store.get(closedProjects, domain.id) || store.get(closedTaskGroups, room.id)) reject('CHAT_PROJECT_BLOCKED')

  const prior = room.managerId
  const generation = number(room.managerGeneration ?? 1, Number.MAX_SAFE_INTEGER - 1)
  if (!prior || prior !== input.expectedManagerId || generation < 1 ||
      generation !== input.expectedManagerGeneration) reject('CHAT_MANAGER_STALE')
  const card = getAgent(store, prior)
  if (!card?.manager || card.id !== prior || card.shared || card.ownerId !== self.accountId ||
      room.agentIds.filter(a => a === prior).length !== 1) reject('CHAT_MANAGER_UNAVAILABLE')

  // The role and its task references stay put. Replacing a sender does not
  // change the human audience or invalidate independently authorized claims.
  const next = createManagerCard(ctx, self)
  room.managerRoleId ??= prior
  store.set<Retired>(retired, prior, {
    roomId: room.id, ownerId: room.ownerId, roleId: room.managerRoleId, generation,
  })
  // Preserve the role on cached historical messages. An empty term adds no
  // history, and users joining later never receive past sender identities.
  if (room.lastSeq > (room.managerHistory?.at(-1)?.through ?? 0)) {
    (room.managerHistory ??= []).push({ id: prior, through: room.lastSeq })
  }
  room.managerGeneration = generation + 1
  room.managerId = next.id
  room.agentIds = room.agentIds.map(a => a === prior ? next.id : a)
  room.updatedAt = now
  persist(ctx, room)
}
