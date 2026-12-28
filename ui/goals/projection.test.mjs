import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { createSSRApp, h, shallowRef } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'
import { key } from '../desk.ts'

const component = new URL('../components/Tasks.vue', import.meta.url)
const hooks = registerHooks({ load(url, context, next) {
  if (url === component.href) {
    const { descriptor } = parse(readFileSync(component, 'utf8'))
    const { content } = compileScript(descriptor, { id: 'task-panel', inlineTemplate: true })
    return { shortCircuit:true, format:'module-typescript', source:content }
  }
  if (url.endsWith('.vue')) return { shortCircuit:true, format:'module', source:'export default {render:()=>null}' }
  return next(url, context)
} })
const Tasks = await import(component).then(m => m.default).finally(() => hooks.deregister())

async function panel(project) {
  const chat = { kind:'project', id:'room', ownerId:'owner', title:'月报项目' }
  const app = createSSRApp({ render:() => h(Tasks, {chat, project}) })
  const state = shallowRef({projects:project ? [project] : [], conversations:[chat], friends:[], agents:[]})
  app.provide(key, {state, me:project ? 'owner' : 'member'})
  return renderToString(app)
}

test('未同步的任务面板区分本机历史、真正的空列表和仅可参与群聊的成员', async () => {
  const base = {conversationId:'room', status:'active', tasks:[], events:[]}
  const current = await panel({...base, goal:'核实馆藏变动', goalVersion:2, control:{canRun:true}})
  assert.match(current, /核实馆藏变动/)
  assert.match(current, /目标变更 · 第 2 版/)
  assert.match(current, /暂无已派发任务/)
  const pending = {...base, goal:'', progressPending:true, control:{canRun:false, label:'由另一台设备调度'}}
  const unknown = await panel(pending)
  assert.match(unknown, /调度端进度未同步/)
  assert.match(unknown, /整个项目的调度/)
  assert.doesNotMatch(unknown, /目标变更|月报项目|暂无已派发任务|暂无工作动态|发布计划|项目结项/)
  const history = await panel({...pending, tasks:[{id:'old', title:'旧稿', status:'submitted', assigneeId:'agent'}]})
  assert.match(history, /本机保留的任务记录/)
  assert.match(history, /旧稿/)
  const member = await panel()
  assert.match(member, /本群的工作安排/)
  assert.doesNotMatch(member, /调度端进度未同步|整个项目的调度|项目目标/)
})
