import type { Settings } from '../../../shared/api.ts'
import type { Installation } from '../../config.ts'

/** Every case owns its configuration and has an in-process model response. */
export function modelFixture(content: string) {
  const settings: Settings = {
    workspace: '.', notifications: false, retryCount: 0, retentionDays: 1, skillDepth: 2,
    model: { provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'fixture', effort: 'low',
      roles: ['chat', 'manager', 'planning'] },
  }
  const port: NonNullable<Installation['modelPort']> = {
    fetch: async () => Response.json({ model: 'fixture',
      choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }),
  }
  return { settings: () => settings, signal: new AbortController().signal, port, modelPort: port,
    authorize: async () => true, canRun: () => true }
}
