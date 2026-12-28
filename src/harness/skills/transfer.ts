import type { Store } from '../../kernel/store/index.ts'
import { check, digest, key, ownerKey } from './common.ts'
import { experienceTables, type ExperienceEvent, type Lesson } from './experience.ts'
import { tables, refId, type Header, type Binding } from './library.ts'
import type { Run } from './manager.ts'
import type { TrialRecord } from './trials.ts'

type Reader = Pick<Store, 'entries' | 'list' | 'get'>

export interface LearningManifest {
  contract: 'maxfo.learning/1'
  methods: number
  observations: number
  revisions: number
  trialsInProgress: number
  activeRuns: number
  pendingEffects: number
  checksum: string
}

/** Trusted writer-domain use only. The kernel transports immutable records
 * and enforces fencing, lineage and tombstones. This module validates the
 * skill/experience contract at the same cut, without giving the replacement
 * a write capability. Use verifyLearningManifest in DomainStore.publish. */
export function learningManifest(reader: Reader): LearningManifest {
  const evidence = experienceTables
  const methods = reader.list<Lesson>(evidence.lessons)
  const heads = reader.list<Header>(tables.heads)
  const sections: [string, string][] = []
  let observations = 0
  for (const lesson of methods) {
    const bucket = evidence.events(lesson)
    const rows = reader.list<ExperienceEvent>(bucket).sort((a, b) => a.ordinal - b.ordinal)
    const count = reader.get<number>(evidence.positions, key(lesson.experienceId, lesson.revision)) ?? 0
    check(rows.length === count && rows.every((row, i) => row.ordinal === i + 1), 'Incomplete experience evidence')
    sections.push([bucket, digest(rows)])
    observations += rows.length
  }
  for (const header of heads) {
    const id = refId(header)
    const body = reader.get<{scriptNames: string[]}>(tables.bodies, id)
    if (header.status === 'removed') {
      check(!body, 'Removed content reappeared')
      continue
    }
    check(['draft', 'ready', 'broken'].includes(header.status) && body, 'Unrecognized or incomplete skill revision')
    for (const name of body.scriptNames) {
      check(reader.get(tables.scripts, key(id, name)) !== undefined, 'Missing script')
    }
  }
  for (const binding of reader.list<Binding>(tables.bindings)) {
    const row = reader.get<Header>(tables.heads, refId(binding.current))
    check(row && row.status !== 'removed', 'Unresolved activation')
  }
  let activeRuns = 0
  let pendingEffects = 0
  let trialsInProgress = 0
  for (const [id, row] of reader.entries<Run>(tables.runs)) {
    check(id === key(ownerKey(row.actor), row.id) && ['active', 'cancelled', 'complete'].includes(row.status),
      'Invalid skill run')
    const pending = Object.values(row.steps).filter(step => step.result.status === 'waiting').length
    check(!pending || row.status === 'active', 'Inconsistent tool operation')
    if (row.status === 'active') {
      activeRuns++
      pendingEffects += pending
      for (const graph of Object.values(row.graphs)) {
        for (const node of Object.keys(graph.pins)) check(reader.get(tables.bodies, node), 'Missing pinned revision')
      }
    }
  }
  for (const batch of reader.list<TrialRecord>(tables.trials)) {
    check(batch.attempts.length === (batch.plan.repeats ?? 1) * batch.plan.samples.length, 'Incomplete trial')
    if (batch.status === 'running') trialsInProgress++
  }
  for (const bucket of [...Object.values(tables), evidence.lessons, evidence.latest, evidence.seen, evidence.proofs,
    evidence.settings, evidence.positions]) {
    const rows = reader.entries(bucket).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    sections.push([bucket, digest(rows)])
  }
  sections.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return {
    contract: 'maxfo.learning/1', methods: methods.length, observations, revisions: heads.length,
    trialsInProgress, activeRuns, pendingEffects, checksum: digest(sections),
  }
}

export function verifyLearningManifest(reader: Reader, expected: LearningManifest) {
  check(expected.contract === 'maxfo.learning/1' && digest(learningManifest(reader)) === digest(expected),
    'Learning state mismatch')
}
