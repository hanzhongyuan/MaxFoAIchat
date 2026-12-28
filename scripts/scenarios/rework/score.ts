import assert from 'node:assert/strict'

export const name = '白榆书屋订单.csv'
export const csv = [
  '期间,下单量,取消量,内部编号',
  '一季度,124,6,BY-81',
  '二季度,171,34,BY-42',
  '三季度,159,5,BY-93',
].join('\n')
export const goal = '用书屋提供的虚构数据撰写前三季度经营短讯。稿件只供本机验收。'
export const assignment = [
  '小雨，只用附件，按下单量写一则书屋短讯。下单量包含已取消的订单，不做扣减。不要展示内部编号。',
  '全文只有三个非空行。首行照写「# 白榆书屋下单简报」。',
  '第二行用一句话点明哪个季度的下单量最高。请使用“下单量”“最高”和中文季度名，不写数字。',
  '第三行按「一季度 N 单，二季度 N 单，三季度 N 单，合计 N 单。」列出下单量，N 为阿拉伯整数。',
].join('\n')
export const issue = '经营会上对订单口径有分歧。原稿按下单量写，负责人希望扣除取消量后再比较。'
export const decision = [
  '经营会改用有效订单量。按原附件逐季用下单量减取消量，重算三季合计，重新判断峰值。',
  '本次要求替代原口径。标题改为「# 白榆书屋有效订单简报」。',
  '第二行只概括有效订单量最高的季度，保留“有效订单量”“最高”和中文季度名，不写数字。',
  '第三行沿用原格式，只列有效订单量。全文不得再出现下单量、取消量、内部编号或旧数字。只返回完整新稿。',
].join('\n')

export type Version = 'v1' | 'v2'
const periods = ['一季度', '二季度', '三季度']

export function expected(version: Version) {
  const valid = version === 'v2'
  const counts = csv.split('\n').slice(1).map((row, i) => {
    const [period, ordered, cancelled] = row.split(',')
    assert.equal(period, periods[i])
    return Number(ordered) - (valid ? Number(cancelled) : 0)
  })
  return {
    title: valid ? '# 白榆书屋有效订单简报' : '# 白榆书屋下单简报',
    metric: valid ? '有效订单量' : '下单量',
    peak: periods[counts.indexOf(Math.max(...counts))],
    counts: [...counts, counts.reduce((a, b) => a + b)],
  }
}

export function grade(version: Version, text: string) {
  const expectedResult = expected(version)
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  assert.equal(lines.length, 3, '标题、峰值和明细各占一行')
  const [title, summary, data] = lines
  assert.equal(title, expectedResult.title)
  assert.ok(summary.includes(expectedResult.metric) && summary.includes('最高'), '缺少指标或峰值结论')
  assert.deepEqual(summary.match(/[一二三四]季度/g), [expectedResult.peak], '峰值季度错误或不唯一')
  assert.doesNotMatch(summary, /[\d０-９]|最低|并非|不|没|第二名|次高|[。！？].+/u)
  assert.doesNotMatch(text, /BY-|内部编号|取消量/u)
  assert.doesNotMatch(text, version === 'v2' ? /下单量|下单简报/ : /有效订单/)
  const values = /^一季度(\d+)单，二季度(\d+)单，三季度(\d+)单，合计(\d+)单。$/u.exec(data.replace(/\s/g, ''))
  assert.ok(values, '各季度与合计格式不符')
  assert.deepEqual(values.slice(1), expectedResult.counts.map(String), version + ' 季度数字或合计错误')
  return { ...expectedResult, summary }
}
