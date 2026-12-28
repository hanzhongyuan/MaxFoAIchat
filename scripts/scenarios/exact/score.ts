import { isDeepStrictEqual as same } from 'node:util'
import type { CallRecord } from '../../../src/harness/model/index.ts'
import type { RunLimits, RuntimeOperation } from '../../../src/harness/runtime/index.ts'
import type { ToolArgs, ToolResponse } from '../../../src/harness/tools/index.ts'
import type { transport } from '../effects/queue.ts'
import { lookupRef, scenarios, type Desk, type Version } from './cases.ts'

export interface Execution {
  ref: string
  args: ToolArgs
  operationId: string
  requestId: string
  attempt: number
  response: ToolResponse
}

export interface Evidence {
  actorId: string
  workId: string
  witnesses: ReturnType<typeof transport>['witnesses']
  executions: Execution[]
  operations: RuntimeOperation[]
  meters: RunLimits
  modelRequests: string[]
  transmissions: CallRecord[][]
  status: string
  reason: string
  text: string
  failure?: string
}

function validLookup(op: RuntimeOperation, { scenario, version }: Desk) {
  const { args } = op.call
  const output = op.result?.output
  if (op.result?.receipt !== undefined) return false
  if (typeof args.query === 'string') {
    return Array.isArray(output) && output.every(item => scenario.fixtures.some(({ definition, ref }) => {
      const { inputSchema: _, ...fields } = definition
      return (!Object.hasOwn(args, 'service') || args.service === fields.service) && same(item, { ...fields, ref, availability: 'ready' })
    }))
  }
  return scenario.fixtures.some(({ definition, ref }) =>
    (same(args, { ref }) || (version === 'v2' && same(args, { name: definition.name, service: definition.service }))) &&
    same(output, { ...definition, ref, availability: 'ready' }))
}

/** The two arms share all criteria. Extra valid searches cost calls but do not invalidate an answer. */
export function score(desk: Desk, data: Evidence) {
  const { id, version, scenario } = desk
  const { operations, executions, witnesses, meters } = data
  const catalog = lookupRef(version)
  const discovery = operations.filter(op => op.call.ref === catalog)
  const actions = operations.filter(op => op.call.ref !== catalog)
  const checks = {
    completed: !data.failure && data.status === 'answered',
    transport: data.transmissions.length === witnesses.length && data.transmissions.every((row, i) =>
      row.length === 1 && row[0].status === 'ok' && row[0].transmissionId === witnesses[i].transmission),
    answer: data.text.trim().replace(/\s*[|｜]\s*/gu, '｜') === scenario.answer,
    ledger: operations.every(o => o.stage === 'settled' && o.effect === 'read' && o.result?.status === 'succeeded' &&
      o.result.attempts === 1 && o.result.id === o.id && o.result.ref === o.call.ref),
    discovery: discovery.length > 0 && discovery.every(op => validLookup(op, desk)),
    business: actions.length === scenario.expected.length && executions.length === actions.length &&
      scenario.expected.every(({ ref, args, output }) => {
        const action = actions.find(o => o.call.ref === ref)
        const receipt = action?.id
        const actual = executions.find(e => e.operationId === receipt)
        return !!action && !!actual && same(action.call.args, args) && same(action.result?.output, output) &&
          action.result?.receipt === receipt && action.result?.requestId === actual.requestId &&
          actual.ref === ref && actual.attempt === 1 &&
          same(actual.args, args) && same(actual.response, { output, receipt }) &&
          discovery.some(o => o.step < action.step && (o.result?.output as { ref?: string })?.ref === ref)
      }),
    dependency: !scenario.sequential || (actions.length === 2 && actions[0].step < actions[1].step &&
      actions[0].call.ref === scenario.expected[0].ref && actions[1].call.ref === scenario.expected[1].ref),
    billing: meters.models === witnesses.length && meters.models === data.modelRequests.length &&
      meters.tools === operations.length && meters.tools === discovery.length + executions.length,
  }
  const failed = Object.keys(checks).filter(key => !checks[key as keyof typeof checks])
  return {
    id, scenario: scenario.id, named: scenario.named, version, passed: failed.length === 0, failed,
    turns: meters.models, calls: meters.tools, discovery: discovery.length, business: executions.length,
    query: discovery.filter(o => 'query' in o.call.args).length, ref: discovery.filter(o => 'ref' in o.call.args).length,
    exact: discovery.filter(o => 'name' in o.call.args).length,
  }
}

type Score = ReturnType<typeof score>
function total(rows: Score[], version: Version) {
  const arm = rows.filter(row => row.version === version)
  const sum = (key: 'turns' | 'calls' | 'discovery' | 'business' | 'exact') => arm.reduce((n, row) => n + row[key], 0)
  return { count: arm.length, passed: arm.filter(row => row.passed).length, turns: sum('turns'),
    calls: sum('calls'), discovery: sum('discovery'), business: sum('business'), exact: sum('exact') }
}

function compare(rows: Score[]) {
  const v1 = total(rows, 'v1'), v2 = total(rows, 'v2')
  return { v1, v2, saved: { turns: v1.turns - v2.turns, calls: v1.calls - v2.calls, discovery: v1.discovery - v2.discovery } }
}

export function summarize(results: Score[]) {
  return {
    scope: 'local-synthetic-paired-only', all: compare(results), named: compare(results.filter(row => row.named)),
    descriptionOnly: compare(results.filter(row => !row.named)),
    pairs: scenarios.map(s => ({ scenario: s.id, ...compare(results.filter(row => row.scenario === s.id)) })),
    results,
  }
}
