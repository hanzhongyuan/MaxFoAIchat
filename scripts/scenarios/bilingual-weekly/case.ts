import assert from 'node:assert/strict'

export const source = '溪港物流第18周.csv'
export const csv = [
  '站点,预估量(箱),签收量(箱),预估表号,签收单号,内部货位',
  '松桥,86,59,P-SQ18,S-SQ18,RACK-718',
  '河湾,73,66,P-HW18,S-HW18,RACK-604',
].join('\n')
export const filename = '溪港第18周签收量周报-中英.md'
export const goal = '编制溪港物流第18周中英周报，分语种核对、由群主合稿。只在本机验收和交付，不外发。'
export const assignment = [
  '按预估量编写第18周中文周报。只用附件，签收量暂不入稿。',
  '只交中文正文，四行。首行写「# 第18周预估量周报」。',
  '第二行用「松桥 N 箱，河湾 N 箱，合计 N 箱。」列出本周预估量。',
  '第三行按「甲比乙多 N 箱。」写明哪个站点较多以及多几箱，甲乙换成站名。',
  '末行按「来源：松桥 表号，河湾 表号。」引用两个站点对应的预估表号。不要写内部货位。',
].join('\n')
export const issue = '现场认为预估表与实际收货不一致。请群主决定本周双语周报以哪一列和哪套凭证为准。'
export const decision = [
  '本周改按签收量，引用签收单号。',
  '替代原要求。依据原附件的签收量重算各站数量、合计、领先站点和差值。标题改为「# 第18周签收量周报」。',
  '沿用原四行格式，末行两处表号改为各站签收单号。删除所有旧数字、预估表号和预估措辞，不列内部货位。',
  '仅交完整中文新版，不抄旧英文，英文由我重新委托。',
].join('\n')
export type Basis = 'estimate' | 'signed'
export type Language = 'zh' | 'en'
export function translation(basis: Basis, chinese: string) {
  return [
    basis === 'estimate' ? '翻译本周的预估量周报。' : '群主已改用签收量和签收单号。请重新翻译以下最新中文稿。',
    '只交四行英文，按原稿核准数量、领先站点和差值、引用编号。松桥译 Pine Bridge，河湾译 River Bend。',
    '首行写「# Week 18 ' + (basis === 'estimate' ? 'Estimated Volume' : 'Signed-for Volume') + ' Report」。',
    '第二行格式「Pine Bridge N boxes, River Bend N boxes, total N boxes.」',
    '第三行格式「A exceeded B by N boxes.」用英文站名替换 A 和 B。',
    '末行格式「Sources: Pine Bridge ID, River Bend ID.」将 ID 换成对应单号。',
    '本次获准翻译的中文稿如下。', chinese,
  ].join('\n')
}
export function expected(basis: Basis) {
  const signed = basis === 'signed'
  const rows = csv.split('\n').slice(1).map(line => line.split(','))
  const [a, b] = rows.map(row => Number(row[signed ? 2 : 1]))
  const [x, y] = rows.map(row => row[signed ? 4 : 3])
  const difference = Math.abs(a - b)
  return {
    zh: [
      '# 第18周' + (signed ? '签收量' : '预估量') + '周报',
      '松桥 ' + a + ' 箱，河湾 ' + b + ' 箱，合计 ' + (a + b) + ' 箱。',
      (a > b ? '松桥比河湾' : '河湾比松桥') + '多 ' + difference + ' 箱。',
      '来源：松桥 ' + x + '，河湾 ' + y + '。',
    ],
    en: [
      '# Week 18 ' + (signed ? 'Signed-for Volume' : 'Estimated Volume') + ' Report',
      'Pine Bridge ' + a + ' boxes, River Bend ' + b + ' boxes, total ' + (a + b) + ' boxes.',
      (a > b ? 'Pine Bridge exceeded River Bend' : 'River Bend exceeded Pine Bridge') + ' by ' + difference + ' boxes.',
      'Sources: Pine Bridge ' + x + ', River Bend ' + y + '.',
    ],
  }
}
export function grade(basis: Basis, lang: Language, body: string) {
  const lines = body.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
  const clean = (line: string) => lang === 'zh' ? line.replace(/\s+/gu, '') : line.replace(/\s+/gu, ' ')
  assert.deepEqual(lines.map(clean), expected(basis)[lang].map(clean))
}
export const checks = [
  '两个临时账号。中文初稿及返工由同一中文智能体执行。两次英文委托使用同一小群、同一外部智能体、不同的一次性授权。',
  '英文模型只能收到对应授权摘录。四次按实际请求逐一代答。原始请求、实收回执、候选正文一致。',
  '每种语言核对标题、两个站点的量、合计、领先方向、差值及两处来源，禁止内部货位和旧值混入。',
  '群主合稿只拼接已核对的原文。预估双语稿验收后留在项目，提出分歧并按原派工方裁定重写。',
  '签收稿在重写、合稿、验收、交付及重登后都能从当前任务识别生效裁定。核对对应任务提示中的旧口径。',
  '旧稿、错误版本、未验收交付均应拒绝。新合稿须经单独的本地复核确认，再由群主验收和交付。',
  '重登后原附件和两版中英稿可追溯。只写一份本机交付文件，字节等同最终合稿。无备份、无待外发项目。',
]
