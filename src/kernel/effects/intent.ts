import type { Access, Fence, GrantRef } from './authority.ts'
import { EffectAuthority } from './authority.ts'
import { count, digest, ids, requireEffect } from './base.ts'
import { paymentResource, type Payment } from './usage.ts'

/** The host constructs the intent from the final, filtered invocation. Stable ids
 * are allocated by the coordinator, never by untrusted action arguments. */
export interface EffectIntent {
  slot: string
  operationId: string
  effectId: string
  /** Stable name within an operation which can include several effects. */
  effectBranch?: string
  businessKey: string
  /** Explicit link for a revision/recalculation in the same logical position. */
  previousEffectId?: string
  lease: Fence
  access: Access
  required?: Access[]
  target: string
  inputVersion: string
  inputRef?: string
  parameters: unknown
  kind: 'repeatable' | 'irreversible'
  recovery?: 'idempotent' | 'conditional'
  chargeable?: boolean
  payment?: Payment
}

export interface Binding {
  digest: string
  commandHash: string
  operationHash: string
  resource: string
  purpose: string
  dependencies: GrantRef[]
  controlRev: number
  writer: Fence
}

export function intentReference(intent: EffectIntent) {
  const {
    slot, operationId, effectId, businessKey, effectBranch = 'main', target, inputVersion,
    kind, access, parameters, previousEffectId = null, inputRef = null, lease,
  } = intent
  ids(slot, operationId, effectId, businessKey, effectBranch, target, inputVersion, lease.domain, lease.deviceId)
  if (previousEffectId !== null) {
    ids(previousEffectId)
    requireEffect(previousEffectId !== effectId)
  }
  if (inputRef !== null) ids(inputRef)
  requireEffect(kind === 'repeatable' || kind === 'irreversible')
  if (kind === 'irreversible') {
    requireEffect(intent.recovery === 'idempotent' || intent.recovery === 'conditional', 'UNSUPPORTED_EFFECT')
  }
  // Neither the body nor transient auth credentials are persisted. The controller
  // retains any approved input material behind the versioned reference.
  const operationHash = digest({
    slot, domain: lease.domain, operationId, subject: access.subject, action: access.action,
    resource: access.resource, purpose: access.purpose, inputVersion, inputRef,
  })
  const commandHash = digest({
    operationHash, kind, effectId, effectBranch, previousEffectId, businessKey, target, parameters,
    recovery: intent.recovery ?? null, chargeable: intent.chargeable === true, payment: intent.payment ?? null,
  })
  const writer = { domain: lease.domain, deviceId: lease.deviceId, fence: count(lease.fence) }
  const intentHash = digest({ commandHash, writer, access, required: intent.required ?? [] })
  return { commandHash, intentHash, operationHash, writer }
}

export function bind(authority: EffectAuthority, intent: EffectIntent): Binding {
  const { writer, commandHash, operationHash, intentHash } = intentReference(intent)
  const { access, required = [], payment } = intent
  requireEffect(Array.isArray(required) && required.length <= 64)
  const dependencies = authority.authorize(access)
  for (const extra of required) dependencies.push(...authority.authorize(extra))
  if (intent.chargeable || payment) {
    requireEffect(payment, 'PAYMENT_REQUIRED')
    dependencies.push(...authority.authorize({
      grantId: payment.grantId, action: 'pay', subject: access.subject,
      purpose: access.purpose, resource: paymentResource(payment.payer, intent.target),
    }))
  }
  const controlRev = authority.assertOpen(writer.domain)
  authority.assertLease(writer)
  return {
    digest: digest({ intentHash, dependencies, controlRev }), commandHash, operationHash,
    dependencies, writer, controlRev, resource: access.resource, purpose: access.purpose,
  }
}
