import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { hash, now } from './service.mjs'

const button = (where, name) => where.getByRole('button', { name, exact: true })
const click = (where, name) => button(where, name).click()

export async function exercise(page, service, trial, record, dir) {
  const { tasks, title, goal } = trial
  const username = '核单' + randomUUID().slice(0, 8)
  const password = randomUUID()
  const dialog = page.locator('dialog[open]').last()
  const card = i => page.locator('button.task').filter({ hasText: tasks[i].slice(0, 7) })
  const close = async () => {
    await button(dialog, '关闭').last().click()
    await dialog.waitFor({ state: 'hidden' })
  }
  const action = async (name, label) => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/api') && r.request().postDataJSON().action === name),
      click(dialog, label),
    ])
    assert.ok(response.ok(), name + '失败')
    return (await response.json()).data
  }
  const snapshot = async (name, expected, capture = true) => {
    assert.deepEqual(service.errors, [])
    assert.equal(service.count, expected)
    assert.equal(await page.locator('input[type=password],.auth-form,.secret,.mf-secret').count(), 0)
    const screen = await (await dialog.count() ? dialog : page.locator('body')).innerText()
    const item = { name, count: service.count, at: now(), screen, state: record.states.at(-1) }
    if (capture) {
      const file = join(dir, name + '.png')
      await page.mouse.move(1, 1)
      writeFileSync(file, await page.screenshot({ animations: 'disabled' }), { flag: 'wx' })
      item.imageDigest = hash(file)
    }
    record.steps.push(item)
    console.log(name, expected)
  }
  const wait = async (i, status, count) => {
    const end = Date.now() + 1_750_000
    for (;;) {
      assert.deepEqual(service.errors, [])
      const state = record.states.at(-1)?.tasks.find(t => t.title === tasks[i])
      if (service.count >= count && state?.status === status) break
      if (service.count > count || Date.now() > end ||
          (service.count === count && ['submitted', 'failed'].includes(state?.status)
           && record.states.at(-1).count === count && state.status !== status)) {
        assert.fail(JSON.stringify({ count: service.count, state }))
      }
      await delay(150)
    }
    const text = { failed: '需处理', submitted: '待验收', accepted: '已验收' }[status]
    await card(i).filter({ hasText: text }).waitFor()
  }
  const accept = async (i, count) => {
    await wait(i, 'submitted', count)
    await card(i).click()
    const result = dialog.getByLabel('候选稿正文')
    await result.waitFor()
    const content = await result.innerText()
    await snapshot('candidate-' + (i + 1), count, i !== 0)
    record.candidates.push(content)
    const data = await action('project.accept', '验收通过')
    assert.equal(data.projects[0].tasks.find(t => t.title === tasks[i]).status, 'accepted')
    await button(dialog, '正式交付').waitFor()
    await close()
  }
  const failure = async (i, n, name) => {
    await wait(i, 'failed', n)
    await card(i).click()
    await button(dialog, '重试').waitFor()
    assert.equal(await dialog.getByLabel('候选稿正文').count(), 0)
    await snapshot(name, n)
  }
  const retry = async () => {
    await action('project.retry', '重试')
    await close()
  }
  const choose = async (model, effort, count) => {
    await click(dialog, '更换本任务模型')
    const save = button(dialog, '仅修改当前任务')
    const consent = dialog.getByRole('checkbox', { name: /已核对模型与推理强度/ })
    await dialog.getByLabel('任务模型', { exact: true }).fill(model)
    await consent.check()
    await dialog.getByLabel('任务推理强度').selectOption(effort)
    assert.equal(await consent.isChecked(), false)
    assert.ok(await save.isDisabled())
    await snapshot('consent-' + count, count, count === 3)
    await consent.check()
    const data = await action('task.model', '仅修改当前任务')
    const active = data.projects[0].tasks.find(t => t.title === tasks[1])
    assert.deepEqual(active.modelOverride, { model, effort })
    assert.equal(active.status, 'failed')
    await button(dialog, '重试').waitFor()
    await page.waitForResponse(r => r.url().endsWith('/api') && r.request().postDataJSON().action === 'state')
    await snapshot('saved-' + count, count, false)
    await retry()
  }

  await click(page, '注册账号')
  await page.getByRole('textbox', { name: '用户名' }).fill(username)
  await page.locator('[name=password]').fill(password)
  await click(page, '注册并登录')
  await click(page, '进入协作台')
  await click(page, '设置')
  await click(page, '模型与岗位')
  await page.locator('.mf-choice').filter({ hasText: '本机模型' }).click()
  await page.getByLabel('本机服务地址').fill(service.endpoint)
  await page.getByLabel('默认模型').fill('general')
  await page.getByLabel('推理强度', { exact: true }).selectOption('medium')
  const chatRole = page.getByLabel('日常对话', { exact: true })
  await click(page.locator('.mf-block').filter({ has: chatRole }), '单独设置')
  await page.getByLabel('日常对话模型').fill('warehouse')
  await page.getByLabel('日常对话推理强度').selectOption('low')
  await click(page, '保存模型设置')
  await action('settings.save', '确认保存')
  await dialog.waitFor({ state: 'hidden' })
  await click(page, '返回聊天')
  await click(page, '新建')
  await click(page.locator('.menu'), '创建智能体')
  await dialog.getByPlaceholder('为智能体取个名字').fill('小林')
  await dialog.getByPlaceholder('例如，产品分析师').fill('仓库台账核对员')
  await action('agent.create', '创建')
  await page.locator('.heading h2').filter({ hasText: '小林' }).waitFor()
  await click(page, '新建')
  await click(page.locator('.menu'), '新建项目群')
  await dialog.getByPlaceholder('输入群名称').fill(title)
  await dialog.getByLabel('项目目标').fill(goal)
  await dialog.getByRole('checkbox', { name: /小林/ }).check()
  await dialog.getByRole('checkbox', { name: /允许加入者/ }).check()
  await action('create', '创建')
  await page.locator('.heading h2').filter({ hasText: title }).waitFor()
  await click(page, '任务')
  await click(page, '发布计划')
  for (const [i, task] of tasks.entries()) {
    if (i) await click(dialog, '添加任务')
    await dialog.getByLabel('任务 ' + (i + 1) + ' 的工作要求').fill(task)
    if (i) await dialog.locator('fieldset').nth(i).getByRole('checkbox').nth(i - 1).check()
  }
  await action('project.plan', '发布计划')
  await dialog.waitFor({ state: 'hidden' })
  await accept(0, 1)
  await failure(1, 2, 'missing')
  await choose('compact', 'high', 2)
  await failure(1, 3, 'unsupported')
  await choose('compact', 'default', 3)
  await failure(1, 5, 'disconnected')
  await choose('editor', 'high', 5)
  await accept(1, 7)
  await failure(2, 9, 'repeated')
  await retry()
  await accept(2, 10)
  await click(page, '设置')
  await click(page, '退出登录')
  await click(dialog, '退出登录')
  await button(page, '登录').waitFor()
  await page.reload()
  await page.locator('[name=username]').fill(username)
  await page.locator('[name=password]').fill(password)
  await click(page, '登录')
  await page.locator('.list .item').filter({ hasText: title }).click()
  await page.locator('.heading h2').filter({ hasText: title }).waitFor()
  await click(page, '任务')
  for (const i of [0, 1, 2]) await wait(i, 'accepted', 10)
  await card(1).click()
  assert.equal(await dialog.getByLabel('候选稿正文').innerText(), record.candidates[1])
  await snapshot('reopened', 10)
  await close()
  await click(page, '设置')
  await click(page, '模型与岗位')
  assert.equal(await page.getByLabel('默认模型').inputValue(), 'general')
  assert.equal(await page.getByLabel('推理强度', { exact: true }).inputValue(), 'medium')
  assert.equal(await page.getByLabel('日常对话模型').inputValue(), 'warehouse')
  assert.equal(await page.getByLabel('日常对话推理强度').inputValue(), 'low')
  await snapshot('defaults', 10)
}
