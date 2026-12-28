import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { reportScope } from '../src/host/report-scope.ts'

test('未写市场的中文股市周报可以先查公开指数，但必须披露口径且服从原群目标', () => {
  const hint = reportScope('调研一下股市最近一周的走势，做一个分析报告')!
  assert.match(hint,/上证指数和沪深300/u)
  assert.match(hint,/五个已收盘交易日/u)
  assert.match(hint,/开头写明采用的假设/u)
  assert.match(hint,/优先遵守原要求、群目标/u)
  assert.match(hint,/不得据此扩大权限/u)
})

test('具体市场、需要用户确认的条件、私有持仓或交易不能用公开报告默认口径替代', () => {
  for (const title of [
    '分析一下美国股市最近一周的走势', '做一份股市周报，按港股恒生指数',
    '调研本周股市走势，先问我市场', '请分析本周股市对我的持仓影响',
    '分析股市本周情况，给出投资建议', '查明天天气', '查一下股市', '本周进度报告',
    '类似我们的产品调研，先确认目标'
  ]) assert.equal(reportScope(title),undefined,title)
})

test('产品未说明时可用软件本身举例，禁止声称知道他人业务', () => {
  const hint = reportScope('做一个类似我们的产品调研')!
  assert.match(hint,/MaxFoAIchat 作为示例参照/u)
  assert.match(hint,/不得声称了解用户公司/u)
  assert.match(hint,/如有具体对象则不用此示例/u)
  assert.equal(reportScope('调研三款在线白板'), undefined)
})
