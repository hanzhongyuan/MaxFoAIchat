import type { Tool, ToolExecutionContext } from '../../../tools/index.ts'

export function executionContext(): ToolExecutionContext {
  return {
    actorId: 'writer', runId: 'run', taskId: 'report', main: true, operationId: 'read',
    effectId: 'effect', requestId: 'request', attempt: 1, deadline: Date.now() + 30_000,
    signal: new AbortController().signal,
  }
}

export function sampleTool(name: string, execute: Tool['execute']): Tool {
  return {
    service: 'local.sample', bindingRef: 'sample', name, version: '1.0.0',
    effect: 'read', description: '读取样例编号',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    execute,
  }
}
