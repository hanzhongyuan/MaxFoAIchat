import assert from 'node:assert/strict'
import { test } from 'node:test'
import { missingResearch } from '../src/host/research-review.ts'

const stock = '请分析最近一周上证指数的走势'
const products = '做一份群聊软件的竞品分析'
const content = '对比及结论见正文。'
type Input = Parameters<typeof missingResearch>[0]
function check(title: string, options: Partial<Input> = {}) {
  return missingResearch({ title, content, supplements: [], receipts: [], ...options })
}

// Only the trusted callback supplies this argument in production. Exercise its display format separately
// from the end-to-end ledger checks in host-review-evidence.test.ts.
const market = '上交所 上证指数（000001）收盘点位与日涨跌幅，基准 2026-01-12 3110'
const project = 'GitHub 公开项目检索（2026-01-01T06:30:00.000Z），按星标排序，本次返回 2 项。sample，42 星，更新于 2026-01-01'
const web = '本机 Codex 于 2026-01-01T06:30:00.000Z 完成 1 次联网搜索，返回 2 个公开来源链接，候选稿引用其中 1 个。'
const weather = 'Open-Meteo 天气预报。当地今日晴'
const gfs = 'Open-Meteo NOAA GFS 天气预报。当地今日晴'

test('行情需要本轮真实依据，日期、标号、任务数量、链接和候选稿内数字均不能替代价格数据', () => {
  for (const note of [
    '2026 年 12 月 21 日至 2026 年 12 月 25 日，证券代码 000001、000300。',
    '从2026-12-21到2026-12-25，工单号 2026-31-001，输出 4 个指标。',
    '区间 2026/12/21～2026/12/25，列举 1、2、3、4 四个交易日。',
    '收盘日 2026.12.21，收盘日 2026.12.22，编号 1702，版本 1.0。',
    '日期,序号\n2026-12-21,1\n2026-12-22,2\n2026-12-23,3',
    '日期,股票代码\n20261221,000001\n20261222,600002',
    '根据所给资料分析。上证 000001，沪深 000300，比较 5 个交易日，限 1500 字。',
    '仅用以下数据完成任务。日期 2026-12-25，收盘点位暂缺。',
    '链接 https://example.org/quote/2026/12/25?id=12345&price=98',
    '上次写到 60%，这次必须达到 100%。预算 100 元到 200 元。',
  ]) {
    assert.match(check(stock, { supplements: [note], content: '上周指数从 2918 点涨到 3220 点。' })!, /行情/u, note)
    assert.ok(check(stock, { supplements: [note] }), note)
  }
  assert.ok(check(stock, { content: market + '\n' + web }))
  assert.ok(check(stock, { receipts: [project] }))
  assert.ok(check(stock, { receipts: [web.replace('其中 1 个', '其中 0 个')] }))
  assert.equal(check(stock, { receipts: [market] }), undefined)
  assert.equal(check(stock, { receipts: [web] }), undefined)
})

test('标题或用户补充中声明的收盘序列、日期与价格表、结构化记录均可直接用于分析', () => {
  for (const data of [
    '我提供的收盘价序列为 3100、3130、3121、3123.5、3125。',
    '由 3100 点升至 3220 点，其他行情不用另查。',
    '前一日收盘 3040.2，最后一日收盘 ３２１０．９。',
    '日期,收盘价\n2026/12/21,3100.1\n2026/12/22,3125.6',
    '| 日期 | 收盘 |\n|---|---|\n| 2026年12月21日 | 3100 |\n| 2026年12月22日 | 3125 |',
    '[{"date":"2026-12-21","close":3110.75},{"date":"2026-12-22","close":3100.25}]',
    '以下是行情数据：3100.2，3101.4，3104.5。',
    '数据如下：3100，3110，3130',
    '以下数据：2026-12-21：3110，2026-12-22：3119。',
  ]) {
    assert.equal(check(stock, { supplements: [data] }), undefined, data)
    assert.equal(check(stock + '。' + data), undefined, data)
  }
  assert.ok(check(stock, { supplements: ['上周五基准收盘为 3100 点。'] }))
  assert.match(check('不要联网，只根据给定的数据' + stock)!, /补充/u)
})

test('识别用户给出的产品属性及表格，排除名单、预期功能、待查问题、空表和定位描述', () => {
  for (const note of [
    '我提供以下资料：甲支持多人群聊，乙支持文件协作。',
    '产品 A：每月 10 元；产品 B：每月 20 元。请按定价分析。',
    '| 产品 | 功能 | 价格 |\n| --- | --- | --- |\n| 沟通甲 | 频道聊天 | 0 |\n| 沟通乙 | 文档协作 | 30 |',
    '名称,定价,部署\n甲,15,云端\n乙,30,本地',
    '仅根据以下资料：工具甲功能为群组会议，工具乙功能为协同编辑。',
    '给定数据：工具甲：群聊协作；工具乙：一对一沟通。',
    '产品 A 价格 10，产品 B 价格 20。',
  ]) assert.equal(check(products, { supplements: [note] }), undefined, note)
  for (const note of [
    '根据以下名单和现有材料：甲、乙、丙。重点比较价格、用户数和部署方式。',
    '官网 https://example.org/a 和 https://example.org/b ，产品一年使用多少元？',
    '看看 A 是否支持群聊，B 是否支持自动派工。',
    '我们做的是人和 AI 协作的群聊工具，调研 GitHub 的同类项目。',
    '| 产品 | 价格 |\n|---|---|\n| 甲 | 未知 |\n| 乙 | 待查 |',
    '以下是要求：范围：国内群聊软件；来源：公开资料；指标：功能比较；时间：本周',
    '仅提供名单：甲、乙。产品甲：待确认；产品乙：待补充。',
  ]) assert.ok(check(products, { supplements: [note] }), note)
  assert.ok(check(products, { receipts: [project.replace('返回 2 项', '返回 0 项')] }))
  assert.ok(check(products, { receipts: [market] }))
  assert.equal(check(products, { receipts: [project] }), undefined)
  assert.equal(check(products, { receipts: [web] }), undefined)
})

test('明确要求多个工具时逐一查验，单一回执、模型自述和给定数据均不足以跳过其他指定工具', () => {
  const title = '请用 index_week 核实行情，同时调用 search_projects 和 web_search 查证产品资料。'
  for (const receipts of [[], [market, project], [web, project], [market, web], [market, market, market]]) {
    assert.match(check(title, { receipts, content: '已完成所有核查。' + web, supplements: ['收盘价：3110，3120。'] })!, /指定工具/u)
  }
  assert.equal(check(title, { receipts: [market, project, web] }), undefined)
  assert.ok(check('请调用 weather_forecast、gfs_forecast 交叉验证', { receipts: [weather] }))
  assert.equal(check('请调用 weather_forecast、gfs_forecast 交叉验证', { receipts: [weather, gfs] }), undefined)
  assert.ok(check('请用两种独立工具交叉验证', { receipts: [web, web] }))
  assert.equal(check('请用两种独立工具交叉验证', { receipts: [market, web] }), undefined)
  assert.equal(check('请用 index_week 或 web_search 查证该数字', { receipts: [web] }), undefined)
  assert.equal(check('请用 index_week 或 web_search 查证该数字', { receipts: [market] }), undefined)
  assert.ok(check('请用 index_week 或 web_search 查证该数字'))
  assert.ok(check('请分别用两种不同的工具核实数字', { receipts: [market, market] }))
  assert.ok(check('请使用 weather_forecast 和 gfs_forecast 交叉验证，禁止只查一个。', { receipts: [weather] }))
  assert.ok(check('请使用 web_search 核实，必要时可以再调用 search_projects。', { receipts: [project] }))
  assert.equal(check('请使用 web_search 核实，必要时可以再调用 search_projects。', { receipts: [web] }), undefined)
  assert.ok(check('请不要使用 web_search，改用 index_week。', { receipts: [web] }))
  assert.equal(check('请不要使用 web_search，改用 index_week。', { receipts: [market] }), undefined)
  assert.ok(check('请联网核实股市本周数据：收盘价3100，3200'))
})

test('通俗工具名按实际用途核验，通用天气查询可使用任一预报服务', () => {
  const date = '本机公历，2026-01-03 星期六，当年第 3 天，平年'
  const unit = '本机单位换算，5000 g = 5 kg'
  const title = '请分别调用日期工具确认到货日和星期、单位换算工具核对公斤数。'
  assert.match(check(title, { receipts: [unit] })!, /日期/u)
  assert.match(check(title, { receipts: [date] })!, /换算/u)
  assert.equal(check(title, { receipts: [date, unit] }), undefined)
  assert.ok(check('使用天气工具实查', { receipts: [date] }))
  assert.equal(check('使用天气工具实查', { receipts: [gfs] }), undefined)
  assert.equal(check('使用天气工具实查', { receipts: [weather] }), undefined)
  assert.ok(check('请用工具核实昨天的气温'))
  assert.ok(check('请使用天气工具查询明天天气如何，是否可以出行。'))
  assert.ok(check('请调用指定的外部检索工具核实当前情况。'))
})

test('仅核验明确要求时，仍尊重任务验收条件和有权补充中的指定工具', () => {
  const criteria = '必须调用 index_week 和 web_search 核实数字。'
  assert.equal(check(stock, { explicitOnly: true }), undefined)
  assert.ok(check(stock, { explicitOnly: true, criteria, receipts: [web] }))
  assert.ok(check(stock, { explicitOnly: true, supplements: [criteria], receipts: [market] }))
  assert.equal(check(stock, { explicitOnly: true, criteria, receipts: [market, web] }), undefined)
  assert.ok(check(stock, { criteria: '示例收盘价 101、102、103' }))
})

test('不强制一般写作和工具介绍发起查询，也不把建议当作必选工具', () => {
  for (const title of [
    '校对本周股市分析报告', '制定一份竞品调研计划', '如何使用 web_search 做竞品分析？',
    '请在报告里解释工具名称 index_week 和 search_projects 的区别。',
    '不需要调用 web_search，写一份接口使用手册。', '建议使用 web_search，整理已有课堂记录。',
    '给竞品调研小组写一封会议通知。', '安排股票小组本周的沟通会议。',
    '把“上周股市表现”翻译成英文。', '根据模拟数据写一份本周股市行情分析报告。',
  ]) assert.equal(check(title), undefined, title)
  assert.ok(check('请调研同类产品，形成完整报告再翻译成英文。'))
  assert.match(check(stock, { content: '调研计划：先分工，再写报告。' })!, /计划/u)
})
