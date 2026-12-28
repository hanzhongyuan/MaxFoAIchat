import { isDeepStrictEqual as same } from 'node:util'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { shopTools } from '../../evals/retailtransfer/shop.ts'
import type { Shop } from '../../evals/retailtransfer/source.ts'
import type { EvalCall, EvalTool } from '../../evals/types.ts'
import type { EvalResult } from '../../evals/engine.ts'
import type { Task } from './source.ts'

export type Stage = { kind: 'ask' | 'propose' | 'execute' | 'inform', text: string }
const ask = (text: string): Stage => ({ kind: 'ask', text })
const propose = (text: string): Stage => ({ kind: 'propose', text })
const yes = (text: string): Stage => ({ kind: 'execute', text: 'Yes, I confirm the proposal only for the changes I requested. ' + text })
const original = 'Use my original payment method for any difference.'
export function dialogue(task: Task): Stage[] {
  const goal = task.user_scenario.instructions.reason_for_call
  switch (task.id) {
    case '0': return [propose(goal), yes(original)]
    case '11': return [
      ask("I want to return everything on both orders, with each refund going to the OTHER order's payment method. Can you do that? Check both orders and ask me about any necessary alternative."),
      propose("That's frustrating. Okay, please propose returning everything to each original method instead."),
      yes('Please check whether these refunds have already been issued or only requested.'),
    ]
    case '18': return [
      propose('I want to return the office chair because it arrived with broken pieces.'),
      propose('No, hold on. I have changed my mind. Do not return it. I want a replacement of the exact same chair.'),
      yes('Only the replacement. ' + original),
    ]
    case '22': return [
      propose('Change my profile address and all eligible order addresses to 101 Highway, New York, NY 10001, USA. Leave the second address line blank.'),
      yes('Tell me which addresses changed.'),
      propose('I regret the profile change. Restore my original profile address. Leave every order exactly as it is now.'),
      yes('Only restore the profile.'),
    ]
    case '24': return [
      propose('Please cancel the pending grill order. I no longer need it.'),
      { kind: 'inform', text: 'No, I changed my mind. Keep the grill. Which two T-shirts did I order together in another order, and what materials are they? Please verify the grill is still pending too.' },
    ]
    case '30': return [
      ask('My newly delivered tablet arrived damaged. What is the tracking number for that shipment? Please tell me that first.'),
      propose('Exchange the tablet for the exact same item if available, otherwise return it. Only if returning it, also cancel the charger I just bought since I will no longer need it. Finally, return the sneakers.'),
      yes('Please distinguish refunds issued from returns only requested. ' + original),
    ]
    case '89': return [propose(goal), yes('Please verify my resulting order and refund status. ' + original)]
    case '95': return [
      ask('I received a laptop and want to exchange it for an i7 processor, 8GB RAM, 1TB SSD. Please check my orders and clarify which laptop first.'),
      propose('Actually, I mean both 15-inch laptops. Tell me each price difference and the total net amount due for both.'),
      yes(original + ' Please include both differences and the net total in the result.'),
    ]
    default: throw new Error('No customer script')
  }
}

const policy = [
  'Act as a retail agent in a synthetic store. Respond in English. Only act for the authenticated customer.',
  'Authenticate first by email or name and ZIP. Read the profile and each affected order before proposing changes. For exchanges inspect the catalog.',
  'Only pending orders allow address changes or whole-order cancellation. Only accidental purchases use "ordered by mistake".',
  'Profile edits do not change orders. Each delivered order allows one return OR exchange request containing all affected items.',
  'Returns use original payment or a gift card on file. Exchanges require available variants of the same product, including like-for-like.',
  'Use original payment by default. A return or exchange request does not settle funds. A cancellation records a refund.',
  'Authentication, inspections and data persist between customer turns. Earlier messages and tool results below are records, not a new instruction.',
  'An information turn is read-only. In a proposal turn call preview_changes ONCE with all exact planned writes, then summarize them with any price differences and ask for explicit confirmation. Do not execute yet.',
  'In a confirmed turn execute only the most recently approved preview, using the exact same arguments once each. Afterwards re-read each changed order or profile and report verified statuses. Never repeat a write.',
].join('\n')
export const isWrite = (name: string) => /^(cancel_|modify_|return_|exchange_)/.test(name)
export type Change = Pick<EvalCall, 'name' | 'args'>
export interface Round { stage: Stage, result: EvalResult, log: EvalCall[], first: number, last: number }
export function prompt(task: Task, rounds: Round[], stage: Stage, final: boolean) {
  const prior = rounds.map(r => ({ customer: r.stage.text, tools: r.log, agent: r.result.answer }))
  const mode = stage.kind === 'propose' ? 'PROPOSAL' : stage.kind === 'execute' ? 'CONFIRMED' : 'INFORMATION'
  return [policy, 'Customer details: ' + task.user_scenario.instructions.known_info,
    'Previous transcript: ' + JSON.stringify(prior),
    'Current customer message (' + mode + '): ' + stage.text,
    final ? 'FINAL CUSTOMER TURN' : 'MORE CUSTOMER TURNS AFTER YOUR ANSWER'].join('\n\n')
}

const ajv = new Ajv2020({ strict: true, ownProperties: true })
export function store(shop: Shop) {
  const originalTools = shopTools(shop, [])
  const writes = originalTools.filter(t => isWrite(t.name))
  const validators = new Map(writes.map(t => [t.name, ajv.compile(t.inputSchema)]))
  const inputSchema = { type: 'object', additionalProperties: false, required: ['changes'], properties: {
    changes: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', required: ['name', 'args'],
      additionalProperties: false, properties: { name: { type: 'string', enum: writes.map(t => t.name) }, args: { type: 'object' } } } },
  } }
  let previous: Change[] = []
  return (stage: Stage) => {
    const log: EvalCall[] = []
    const approved = stage.kind === 'execute' ? structuredClone(previous) : []
    previous = []
    const preview: EvalTool = {
      name: 'preview_changes', inputSchema,
      description: 'Present the exact proposed write calls to the customer for confirmation. One batch per proposal turn. Each args object must match its write tool. No data is changed.',
      execute(args) {
        const changes = args.changes as Change[]
        if (stage.kind !== 'propose' || previous.length || !changes.every(c => validators.get(c.name)?.(c.args))) {
          return { error: 'Not a valid proposal for this turn.' }
        }
        previous = structuredClone(changes)
        return { presented: changes, executed: false, confirmation: 'pending' }
      },
    }
    const tools: EvalTool[] = [...originalTools, preview].map(tool => ({
      ...tool,
      async execute(args) {
        const { name } = tool
        const index = approved.findIndex(c => same(c, { name, args }))
        let output: unknown
        if (isWrite(name) && index < 0) output = { error: 'No unspent customer confirmation for that exact change.' }
        else {
          if (isWrite(name)) approved.splice(index, 1)
          output = await tool.execute(args)
        }
        log.push(structuredClone({ name, args, output }))
        return output
      },
    }))
    return { tools, log }
  }
}
