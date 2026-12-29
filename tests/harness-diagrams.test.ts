import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import * as parts from '../src/host/harness-catalog.ts'
import * as core from '../src/harness/parts/all.ts'

type Piece = [string, string, string, string[], string]
type Step = [string, string, string[], string, string?]
const root = resolve(import.meta.dirname, '..')
const window = { partFlows: {} as Record<string, Piece>, taskFlows: {} as Record<string, [string, string, Step[]]> }
for (const file of ['agents.js', 'context.js', 'models.js', 'skills.js', 'tasks.js']) {
  runInNewContext(readFileSync(resolve(root, 'docs/harness-flows', file), 'utf8'), { window })
}

test('部件流程与可替换清单一一对应，实现和数据集均可打开', () => {
  assert.deepEqual(Object.keys(window.partFlows).sort(), Object.keys(parts).sort())
  for (const [name, [title, category, file, steps, note]] of Object.entries(window.partFlows)) {
    assert.ok(title && category && note && steps.length >= 3 && steps.every(s => s.trim()), name)
    assert.ok(readFileSync(resolve(root, file), 'utf8').includes("('" + name + "',"), file + ' ' + name)
    const path = Object.hasOwn(core, name) ? 'src/harness/parts/datasets' : 'src/host/part-datasets'
    assert.ok(existsSync(resolve(root, path, name + '.ts')), name)
  }
})

test('任务流程中的部件、默认入口和源码链接均可定位', () => {
  assert.ok(window.taskFlows.chat)
  for (const [name, [title, subtitle, steps]] of Object.entries(window.taskFlows)) {
    assert.ok(title && subtitle && steps.length > 2, name)
    for (const [label, description, names, path] of steps) {
      assert.ok(label && description, name)
      assert.ok(existsSync(resolve(root, path)), path)
      for (const key of names) assert.ok(Object.hasOwn(window.partFlows, key), key)
    }
  }
})
