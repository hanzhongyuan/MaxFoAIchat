export * from '../harness/parts/all.ts'
export { managerIntent } from '../app/automation/manager-intent.ts'
export { managerAnswers } from './manager-answer.ts'
export { managerReview } from './manager-review.ts'
export { suggestPlan } from './plan-draft.ts'
export { embed } from './embeddings.ts'
export { conversationBuilder } from './compression-model.ts'

type Parts = typeof import('./harness-catalog.ts')
export type PartName = keyof Parts
export type Builtin<K extends PartName> = Parts[K]
type Public<T> = Pick<T, keyof T>
type Contract<T> = T extends new (...args: infer A) => infer I
  ? (new (...args: A) => Public<I>) & Omit<T, 'prototype'> : T
export type Replacement<K extends PartName> = Contract<Parts[K]>
export type Decorator<K extends PartName> = (builtin: Builtin<K>) => Replacement<K>
