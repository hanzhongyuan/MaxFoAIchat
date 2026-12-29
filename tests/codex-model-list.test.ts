import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempDisposableSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createCloud } from '../src/cloud/index.ts'
import { codexModelList } from '../src/host/codex-model-list.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

function fixture(t:TestContext, sqlite=false) {
  const temporary = realpathSync.native(os.tmpdir())
  // Account stores append a long device-scoped path on some Windows hosts.
  const base = sqlite && process.platform==='win32' && temporary.length>100 ? join(process.cwd(),'.cache') : temporary
  mkdirSync(base,{recursive:true})
  const root = mkdtempDisposableSync(join(base,'codex-list-'))
  t.after(() => root.remove())
  const home = join(root.path, 'home')
  const folder = join(home, '.codex')
  const file = join(folder, 'models_cache.json')
  mkdirSync(home)
  t.mock.method(os, 'homedir', () => home)
  return {root:root.path, folder, file}
}

const visible = (slug:unknown) => ({slug, visibility:'list'})
const cache = (slug:string) => JSON.stringify({models:[visible(slug)]})

test('模型建议只投影合法可见 ID，保留顺序、去重、限长，按需重读', async t => {
  const {folder,file} = fixture(t)
  mkdirSync(folder)
  const longest = 'x'.repeat(128)
  writeFileSync(file, JSON.stringify({unrelated:'ignored',models:[
    {...visible('z-2.0'), extra:'ignored'}, {slug:'hidden', visibility:'hide'}, {slug:'missing'},
    {slug:'unknown', visibility:'other'}, visible('z-2.0'), visible('a_3'), visible(longest),
    ...['', '-bad', '注释', 'has space', 'name/file', 'one\ntwo', 'x'.repeat(129), 'codex-default', 123, null].map(visible),
    null, false, {},
  ]}))
  assert.deepEqual(await codexModelList(), {models:['z-2.0','a_3',longest]})
  const many = Array.from({length:150},(_,i)=>visible('model-'+i))
  writeFileSync(file,JSON.stringify({models:many}))
  assert.deepEqual((await codexModelList()).models,many.slice(0,128).map(m=>m.slug))
  writeFileSync(file,cache('new-model'))
  assert.deepEqual(await codexModelList(),{models:['new-model']})
})

test('缺失、畸形、非文件或超出大小限制时仍可手填', async t => {
  const {folder,file} = fixture(t)
  assert.deepEqual(await codexModelList(),{models:[]})
  mkdirSync(folder)
  assert.deepEqual(await codexModelList(),{models:[]})
  for (const body of ['', '{', 'null', '[]', '{"models":{}}', cache('too-large')+' '.repeat(4*1024*1024)]) {
    writeFileSync(file,body)
    assert.deepEqual(await codexModelList(),{models:[]})
  }
  renameSync(file,join(folder,'old'))
  mkdirSync(file)
  assert.deepEqual(await codexModelList(),{models:[]})
})

test('不跟随模型元数据目录的链接或 Windows 目录联接', async t => {
  const {root,folder} = fixture(t)
  const source = join(root,'external')
  mkdirSync(source)
  writeFileSync(join(source,'models_cache.json'),cache('redirected'))
  try { symlinkSync(source,folder,process.platform==='win32'?'junction':'dir') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code!=='EPERM') throw error
    return t.skip('当前测试环境不允许创建目录联接')
  }
  assert.deepEqual(await codexModelList(),{models:[]})
})

test('不读取链接到其他文件的模型缓存', async t => {
  const {folder,file,root} = fixture(t)
  mkdirSync(folder)
  const other = join(root,'other.json')
  writeFileSync(other,cache('redirected'))
  try { linkSync(other,file) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code!=='EPERM') throw error
    return t.skip('当前测试环境不允许创建硬链接')
  }
  assert.deepEqual(await codexModelList(),{models:[]})
  if (process.platform!=='win32') {
    renameSync(file,join(folder,'old'))
    symlinkSync(other,file)
    assert.deepEqual(await codexModelList(),{models:[]})
  }
})

test('只在单机窗口显式查询时返回模型建议，忽略传入路径，不刷新工作区或调用模型', async t => {
  const {root,folder,file} = fixture(t,true)
  mkdirSync(folder)
  writeFileSync(file,cache('local-only'))
  const other = join(root,'other.json')
  writeFileSync(other,cache('wrong-file'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const config = installation(join(root,'app'),'embedded')
  const available = t.mock.fn(async()=>true)
  const model = t.mock.fn(async()=>Response.json({}))
  config.modelPort = {fetch:model,codexAvailable:available}
  const regular = new Session(config,cloud)
  const personal = new Session(config,cloud,async client => {
    await client.register('本机测试',randomUUID())
  })
  try {
    await assert.rejects(regular.call('codex.models',{}),/仅单机版/)
    const first = await personal.call('state',{})
    assert.equal(first.data.standalone,true)
    assert.ok(!JSON.stringify(first).includes('local-only'))
    const result = await personal.call('codex.models',{path:other})
    assert.deepEqual(result.result,{models:['local-only']})
    assert.ok(!result.data.settings && !result.data.session)
    assert.equal(result.data.standalone,true)
    writeFileSync(file,'bad json')
    assert.deepEqual((await personal.call('codex.models',{})).result,{models:[]})
    assert.equal(model.mock.callCount(),0)
    assert.equal(available.mock.callCount(),0)
  } finally {
    await personal.close()
    await regular.close()
    db.close()
  }
})
