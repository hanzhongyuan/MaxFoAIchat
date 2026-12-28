import { randomUUID } from 'node:crypto'
import type { ProjectAutomation, PublicObservation } from '../app/automation/index.ts'
import type { ConversationView } from '../cloud/chat/types.ts'
import type { HostControl } from './control.ts'
import { isProject, type Rooms } from './rooms.ts'

interface Cursor {
  seat: string
  scope: string
  through: number
  generated: Set<string>
}

/** Only the live scheduling seat observes newly delivered public group text.
 * A new session, takeover or audience starts at the current end of history. */
export class ProjectInbox {
  readonly #rooms: Rooms
  readonly #control: HostControl
  readonly #automation: ProjectAutomation
  readonly #live: () => boolean
  readonly #positions = new Map<string, Cursor>()

  constructor(rooms: Rooms, control: HostControl, automation: ProjectAutomation, live: () => boolean) {
    this.#rooms = rooms
    this.#control = control
    this.#automation = automation
    this.#live = live
  }

  #seat(r: ConversationView) {
    const { accountId } = this.#rooms
    if (!this.#live() || !isProject(r) || !r.membershipId || r.asAgentId || r.ownerId !== accountId || !r.managerId ||
      !r.agentIds.includes(r.managerId) || !r.memberIds.includes(accountId) || r.staleMemberIds?.length ||
      !r.members.some(m => m.accountId === accountId && !m.asAgentId) ||
      this.#rooms.client.session.accountId !== accountId || !this.#control.status(r.id).canRun) return
    if (r.kind === 'task' && !this.#rooms.state.conversations.some(parent => parent.id === r.parentId &&
      parent.kind === 'project' && parent.ownerId === accountId && !parent.asAgentId && !parent.staleMemberIds?.length &&
      parent.memberIds.includes(accountId))) return
    return JSON.stringify([r.membershipId, r.revision, r.managerId, r.managerGeneration])
  }

  scope(id: string) {
    const at = this.#positions.get(id)
    if (!at || !this.#live()) return
    const room = this.#rooms.state.conversations.find(r => r.id === id)
    return room && this.#seat(room) === at.seat && this.#rooms.client.cursor(id) >= room.lastSeq ? at.scope : undefined
  }

  forget(id: string) {
    this.#positions.delete(id)
  }

  // System-generated worker notices (including private pause impact questions)
  // have their own response path. Exclude their exact operation, never the words.
  generated(id: string, clientId: string) {
    this.#positions.get(id)?.generated.add(clientId)
  }

  async refresh() {
    const { state, accountId, client } = this.#rooms
    const present = new Set(state.conversations.map(r => r.id))
    for (const id of this.#positions.keys()) if (!present.has(id)) this.forget(id)
    for (const room of state.conversations) {
      if (!this.#live()) return
      const id = room.id
      const seat = this.#seat(room)
      if (!seat) { this.forget(id); continue }
      const at = this.#positions.get(id)
      if (at?.seat !== seat) {
        this.#positions.set(id, { seat, scope: randomUUID(), through: room.lastSeq, generated: new Set() })
        continue
      }
      if (client.cursor(id) < room.lastSeq) continue
      const incoming: PublicObservation[] = []
      while (at.through < room.lastSeq && this.scope(id) === at.scope) {
        const end = Math.min(at.through + 500, room.lastSeq)
        const { messages } = client.page(room, end + 1, end - at.through)
        for (const m of messages) {
          if (m.seq <= at.through || m.seq > end || m.status !== 'sent' || m.mode !== 'message' ||
            m.conversationId !== id || m.revision !== room.revision ||
            m.attachmentIds?.length || m.data !== undefined || !m.text.trim()) continue
          if (m.agentId) {
            if (m.senderId !== accountId || at.generated.delete(m.clientId) || m.agentId === room.managerId ||
              !room.agentIds.includes(m.agentId) ||
              !state.agents.some(a => a.id === m.agentId && a.ownerId === accountId && !a.manager)) continue
          } else if (m.senderId === accountId && !m.replyTo || !room.memberIds.includes(m.senderId) ||
            !room.members.some(person => person.accountId === m.senderId && !person.asAgentId)) continue
          incoming.push({ id: m.id, authorId: m.agentId ?? m.senderId, agent: !!m.agentId, text: m.text, replyTo: m.replyTo })
        }
        at.through = end
      }
      if (incoming.length) await this.#automation.observeMembers(id, incoming, at.scope)
    }
  }
}
