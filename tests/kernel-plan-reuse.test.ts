import assert from 'node:assert/strict'
import test from 'node:test'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { createAssembly } from '../src/kernel/assembly/index.ts'

const ids = ['org.reuse.first', 'org.reuse.second']

function services() {
  return ids.map(id => ({
    id,
    methods: {
      echo: {
        input: { type: 'string', minLength: 1 },
        output: { type: 'string', minLength: 1 },
        permission: id + '.call',
        examples: [{ input: 'ok', output: 'ok' }],
        handle: (value: unknown) => value,
      },
    },
  }))
}

test('T59 · 每次预检独立创建一个 Ajv，逐契约编译输入和输出并复核信任', t => {
  const compile = t.mock.method(Ajv2020.prototype, 'compile')
  const trusted: string[] = []
  const items = services()
  function build() {
    compile.mock.resetCalls()
    const host = createAssembly(items, { trust(_, plugin) {
      trusted.push(plugin.id)
      return true
    } })
    t.after(() => host.stop())
    const compilers = new Set(compile.mock.calls.map(call => call.this))
    assert.equal(compile.mock.callCount(), items.length * 2)
    assert.equal(compilers.size, 1)
    return { compiler: [...compilers][0], plan: host.plan }
  }
  const first = build()
  const second = build()
  assert.notEqual(first.compiler, second.compiler)
  assert.notEqual(first.plan.contracts, second.plan.contracts)
  assert.equal(first.plan.digest, second.plan.digest)
  assert.deepEqual(trusted, [...ids, ...ids])
  assert.throws(() => createAssembly(items, { trust: () => false }), { code: 'UNTRUSTED_PACKAGE' })
})

test('T59 · 复用编译器仍逐方法检查示例和权限，保留原计划的输入及输出约束', async t => {
  const items = services()
  const method = items[1].methods.echo
  method.handle = value => value === 'bad' ? '' : value
  let allowed = ids[0] + '.call'
  const first = createAssembly(items, { authorize: access => access.permission === allowed })
  t.after(() => first.stop())
  method.examples[0].output = ''
  assert.throws(() => createAssembly(items), { code: 'INVALID_MANIFEST', detail: 'example' })
  method.examples[0].output = 'ok'
  method.input.minLength = 2
  const second = createAssembly(items, { authorize: () => true })
  t.after(() => second.stop())
  assert.notEqual(first.plan.digest, second.plan.digest)
  await first.start()
  await second.start()
  assert.equal(await first.invoke(ids[0], 'echo', 'x'), 'x')
  await assert.rejects(first.invoke(ids[1], 'echo', 'x'), { code: 'DENIED' })
  allowed = ids[1] + '.call'
  assert.equal(await first.invoke(ids[1], 'echo', 'x'), 'x')
  await assert.rejects(second.invoke(ids[1], 'echo', 'x'), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(first.invoke(ids[1], 'echo', 'bad'), { code: 'INVALID_RESULT' })
})
