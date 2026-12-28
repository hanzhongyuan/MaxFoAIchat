import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chatDeliveryExcuse, incompleteAnswer } from '../src/app/automation/task-output.ts'

const request = '做一个类似我们的产品调研'
const excuse = '天气已经查到了，但当前没有群聊消息发送功能，因此我无法直接回复到「弱智群」，也没有发送成功的回执。'

test('已取得天气数据时，客户端回群能力不应由执行者自行宣告缺失', () => {
  const weather = '小满，帮我查广州明天天气怎么样？'
  for (const reply of [excuse, '天气晴。请您帮我复制到群里。', '我已成功回复到「广州外勤群」。']) {
    assert.equal(chatDeliveryExcuse(reply, weather), true)
    assert.match(incompleteAnswer(reply, weather)!, /客户端发送/u)
  }
  assert.equal(incompleteAnswer('广州明天有雨，建议带伞。来源为公开天气预报。', weather), undefined)
  assert.equal(chatDeliveryExcuse(excuse, '请逐字复述这条错误消息'), false)
})

test('调研中的群聊功能说明和跨行的未核实项仍可交给管理员审核', () => {
  for (const body of [
    '甲产品不支持群聊，但可以发送消息。产品乙支持群聊，发送回执情况尚待核实。',
    '产品甲\t不能确认。产品团队群聊\t有消息发送功能。',
    '项目 A\t缺少证据\n项目 B\t支持群聊消息发送。',
    '我们的产品目前没有群聊消息发送回执这一展示项，竞品的做法待实测。',
    '调研结论：我司暂不具备群聊消息发送能力。'
  ]) {
    assert.equal(chatDeliveryExcuse(body, request), false)
    assert.equal(incompleteAnswer(body, request), undefined)
  }
})

test('调研稿中真实的回群借口仍需去掉', () => {
  for (const text of [excuse, '我目前没有群聊消息发送权限。', '已完成调研。请你帮我转发到群里。']) {
    assert.equal(chatDeliveryExcuse(text, request), true)
    assert.match(incompleteAnswer(text, request)!, /客户端发送/u)
  }
})
