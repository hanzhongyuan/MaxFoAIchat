import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = new URL('../ops/desktop/live-reports.mjs', import.meta.url)
const {roleTiming,reviewDecision} = await import(script.href)
const visible = {operation:'处理项目任务',startedAt:'2026/12/29 03:58:47',status:'已完成',kind:'model'}

test('岗位计时仅保留可见字段，按界面精度换算毫秒，未结束不计零',()=>{
  for (const [duration, durationMs] of [['0 ms',0],['287 ms',287],['14.9 秒',14900],['1 分 21 秒',81000]]) {
    const row=roleTiming('日常对话',{...visible,duration,model:'private',demand:'private',response:'private'})
    assert.deepEqual(row,{role:'日常对话',...visible,duration,durationMs})
  }
  for (const status of ['进行中','已中断']) {
    assert.equal(roleTiming('工具管理员',{...visible,status}).durationMs,null)
  }
  assert.throws(()=>roleTiming('日常对话',{...visible,duration:'错误详情'}))
  assert.throws(()=>roleTiming('日常对话',{...visible,operation:'sk-'+'x'.repeat(20)}))
  assert.throws(()=>roleTiming('日常对话',{...visible,startedAt:'未取得'}))
})

test('只保存可识别的管理员判断和短退回理由',()=>{
  const revise={decision:'退回补做'}
  assert.deepEqual(reviewDecision('退回补做\n请删去未核验的经纬度。\n其他内容'),
    {...revise,reason:'请删去未核验的经纬度。'})
  assert.equal(reviewDecision('退回补做\n'+'字'.repeat(200)).reason.length,160)
  assert.deepEqual(reviewDecision('通过，可交付\n其他内容'),{decision:'通过，可交付'})
  assert.deepEqual(reviewDecision('需要用户补充\n其他内容'),{decision:'需要用户补充'})
  assert.equal(reviewDecision('其他内容\n退回补做'),undefined)
  for (const value of ['原文','密码','https://example.invalid','调用参数','sk-'+'x'.repeat(20),'隐形\u200b字符']) {
    assert.deepEqual(reviewDecision('退回补做\n'+value),revise)
  }
})

test('导入脚本不会启动实测，列题不打开浏览器',()=>{
  const imported=spawnSync(process.execPath,['--input-type=module','-e','await import('+JSON.stringify(script.href)+')'],{encoding:'utf8'})
  assert.equal(imported.status,0)
  assert.equal(imported.stdout,'')
  const listed=spawnSync(process.execPath,[fileURLToPath(script),'--list','--case=24'],{encoding:'utf8'})
  assert.equal(listed.status,0)
  assert.match(listed.stdout,/查一下广州明天天气怎么样/)
  assert.doesNotMatch(listed.stdout,/本次记录 |注册临时账号/)
})
