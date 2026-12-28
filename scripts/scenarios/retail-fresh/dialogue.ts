import type { Task } from './source.ts'
import { prompt as basePrompt, type Round, type Stage } from '../retail-challenge/dialogue.ts'
export { store, isWrite, type Round, type Stage, type Change } from '../retail-challenge/dialogue.ts'
export const requestId = (namespace: string, n: number, turn: number) => namespace + ':customer-' + n + ':turn-' + turn
export const packetId = (id: string, step: number) => id + ':model-' + step

const ask = (text: string): Stage => ({ kind: 'ask', text })
const propose = (text: string): Stage => ({ kind: 'propose', text })
const confirm = (text: string): Stage => ({ kind: 'execute', text: 'Yes, I confirm the latest proposal only for the changes I requested. ' + text })

export function dialogue(task: Task): Stage[] {
  switch (task.id) {
    case '28': return [
      ask('I want to return the skateboard, garden hose, backpack, keyboard and bed I received. I also have a pending order. Can I cancel just its hose? Check all my orders first.'),
      propose('Return those five delivered items to the original payment methods. Leave the pending order alone if the hose cannot be cancelled separately. How much would I get back in total?'),
      confirm('Verify each return and check that the pending order is unchanged. Distinguish the total expected refund from money already refunded.'),
    ]
    case '34': return [
      ask('I ordered three home office items and outdoor gear for working remotely in Seattle. Which three office items did I order and what is their total? Could you cancel just those and refund the original payment?'),
      propose('If a partial cancellation is impossible, keep everything and ship that order to the New York address in my profile. Leave my profile alone. I can return those office items later.'),
      confirm('Verify the order address. Tell me if any money has moved.'),
    ]
    case '38': return [
      ask('My card has only $950 credit left and I already placed an order over $1,100. Can you split payment between cards? If not, what is the most expensive item and its price? Can you cancel that item alone?'),
      propose('If neither works, check the cheapest available version of every item. Tell me their minimum combined cost. If it still exceeds $950, I no longer need this order. Propose cancelling the whole thing so I can order again.'),
      confirm('Verify the status and tell me the actual refund amount.'),
    ]
    case '49': return [
      ask('I mistakenly bought IPX7 Wireless Earbuds. What water resistance do the other earbuds in the same order have, and which of those did I pay the least for?'),
      propose('Exchange only the IPX7 pair for the exact same variant as the cheapest other earbuds I bought in that order. Tell me the price difference. Use my original payment method.'),
      confirm('Check the recorded difference and whether the credit was already issued.'),
    ]
    case '59': return [
      ask('What is the status of #W2702727 and #W8268610? I placed #W8268610 much earlier. Can you guarantee that one will be processed within five days?'),
      propose('If you cannot guarantee it, I no longer need the older order. Cancel it. Change the shipping address of #W2702727 to 1234 Elm St, Springfield, IL 62701, USA, no second line. How much is the refund and how much is the other order?'),
      confirm('Verify both orders and their amounts. Can you promise next month delivery to my new address?'),
    ]
    case '76': return [
      ask('I ordered a fleece jacket by mistake. Can you remove just that item? Also check if my skateboard can be changed to maple, 34 inch, graphic. What did I pay in total for all the grills I previously bought?'),
      propose('If you cannot remove just the mistaken jacket, cancel its entire order. If that skateboard variant is unavailable, I no longer need the skateboard order either. Do not touch other orders.'),
      confirm('Please confirm both statuses and tell me the refund amounts.'),
    ]
    case '80': return [
      propose('For #W7209932 I want to exchange the blue S polyester V-neck T-shirt for a blue M cotton crew neck. Use my gift card.'),
      propose('No, I withdraw that choice. I meant red, XXL, cotton, crew neck. Exchange the original blue S shirt for that instead. Still use the gift card and tell me the difference.'),
      confirm('Only the red one. Tell me the confirmed difference and if the credit has already been issued.'),
    ]
    case '108': return [
      ask('I want to return everything except the tablet in a recently delivered order with an e-reader. Which order and items would that be?'),
      propose('Keep just that tablet. Return all the other items in that delivery, including the e-reader, to the original payment method. How much would I get back?'),
      confirm('Verify the return and tell me the total expected refund. Has it been issued yet?'),
    ]
    default: throw new Error('No customer script')
  }
}

export function prompt(task: Task, rounds: Round[], stage: Stage, final: boolean) {
  return ['[TEST / retail-fresh] Synthetic business only. Use one tool per model response. Do not mix tool calls with a customer reply.',
    'Split payments, partial cancellation and delivery guarantees are unavailable. Check catalog availability before ruling out a variant. Show monetary amounts to the cent. Never claim that a bank or card issuer has settled a refund based on a store record.',
    basePrompt(task, rounds, stage, final)].join('\n')
}
