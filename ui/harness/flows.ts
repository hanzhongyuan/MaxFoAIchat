import './flow-source.ts'
import '../../docs/harness-flows/agents.js'
import '../../docs/harness-flows/context.js'
import '../../docs/harness-flows/models.js'
import '../../docs/harness-flows/skills.js'
import '../../docs/harness-flows/tasks.js'

type PartFlow = [title: string, group: string, source: string, steps: string[], note: string]
type TaskStep = [title: string, detail: string, parts: string[], source: string, branch?: string]
type TaskFlow = [title: string, caption: string, steps: TaskStep[]]

declare global {
  interface Window {
    partFlows: Record<string, PartFlow>
    taskFlows: Record<string, TaskFlow>
  }
}

export const { partFlows, taskFlows } = window
