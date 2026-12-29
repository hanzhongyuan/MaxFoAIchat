import assert from 'node:assert/strict'
import { RoleManager, type RoleDefinition, type RoleProbe } from '../../roles/index.ts'
import { withProjectStore } from './helpers/project.ts'

function definition(version: string): RoleDefinition {
  return { roleId: 'memory', purpose: 'recall', contract: 'memory@1', implementation: 'local',
    version, publisher: 'test', artifactDigest: 'digest-' + version, schemaVersions: ['fact:1'] }
}

function options() {
  return { accountId: 'alice', readyToReplace: () => true, environment: () => ({
    trusted: true, purpose: 'recall', contract: 'memory@1', permissionRevision: '1',
    capabilities: [], dependencies: {},
  }) }
}

const probe: RoleProbe = { start: () => true, verify: snapshot => snapshot.records }

export const cases = {
  '试启失败时仍使用原岗位': () => withProjectStore(async db => {
    const roles = new RoleManager(db, options())
    const current = roles.prepare(definition('1'))
    await roles.activate('memory', current.bindingId, { ...probe })
    const upgrade = roles.prepare(definition('2'))
    await assert.rejects(roles.activate('memory', upgrade.bindingId, { ...probe, start: () => false }))
    assert.equal(roles.active('memory').bindingId, current.bindingId)
  }),
  '切换保留原记录并禁止旧岗位继续写入': () => withProjectStore(async db => {
    const roles = new RoleManager(db, options())
    const old = await roles.activate('memory', roles.prepare(definition('1')).bindingId, { ...probe })
    const record = { scopeId: 'project', kind: 'fact' as const, schemaVersion: 'fact:1', bodyRef: 'M42@1' }
    roles.commit(old, 'add', [{ id: 'M42', kind: 'set', expectedRevision: 0, record }])
    const active = await roles.activate('memory', roles.prepare(definition('2')).bindingId, { ...probe })
    assert.notEqual(active.bindingId, old.bindingId)
    assert.throws(() => roles.commit(old, 'remove', [
      { id: 'M42', kind: 'delete', expectedRevision: 1, proofRef: 'obsolete' },
    ]))
    assert.equal(roles.snapshot(active).records.find(item => item.id === 'M42')?.bodyRef, 'M42@1')
  }),
}
