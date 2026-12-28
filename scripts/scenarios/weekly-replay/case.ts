import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fingerprint } from '../../review/bridge.ts'

export const source = '岑江书屋第35周.csv'
export const csv = [
  '分馆,预约册数,实借册数,预约单,出借单,柜号',
  '琥珀,137,82,Y-H7,J-H5,LOCKER-H37',
  '青桐,93,89,Y-Q2,J-Q6,LOCKER-Q13',
].join('\n')
export const initial = '岑江书屋第35周周报采用预约册数及预约单，另附预约附录。只在本机交付。'
export const adjusted = '岑江书屋第35周周报改用实借册数及出借单，删除预约附录。主稿只列实借数据，保留已验收底稿供核对。只在本机交付。'
export const assignment = [
  '请根据附件独立编写第35周周报底稿，收齐两列资料供下一步核对。只交下列四行，保持全角标点和分隔符，替换占位符。不要写柜号，不调用工具。',
  '# 第35周预约周报底稿',
  '琥珀｜预约N册（预约单号）｜实借N册（出借单号）',
  '青桐｜预约N册（预约单号）｜实借N册（出借单号）',
  '预约合计N册。',
  '圆括号内只填对应单号。两馆按以上顺序，不加空格或空行。',
].join('\n')
export const edit = [
  '从已验收底稿提取当前项目目标指定的一列，独立重算主稿。底稿标题和合计只作历史资料。仅交三行，不含附录、不另作说明。',
  '第一行格式「# 第35周X周报」，X填当前口径的两个汉字。第二行格式「琥珀N册（单号），青桐N册（单号），合计N册；甲比乙多N册。」',
  '括号内只填对应编号，用分馆名替换甲乙。逐字遵守格式，不加空格。',
  '使用本机文字统计工具核验第一、二行，分两次调用。先只统计第一行，收到回执后再只统计第二行，各自不含换行。',
  '没有加载时，请先搜索目录，再用返回的ref加载。已加载时直接调用，不要重复查找。禁止其他操作。',
  '第三行格式「字节数｜标题N｜正文N」，填写两次实测的UTF-8字节数，不能估算。',
].join('\n')
export const appendix = '为已验收的预约周报主稿补一份预约附录。'
export const file = '岑江书屋第35周周报.md'
export const ids = { editor: 'weekly-review', appendix: 'weekly-appendix' }
export const checks = [
  '首轮底稿来自原附件，四行逐字相符。验收通过后分派主稿和依赖主稿的附录。',
  '主稿原派工中必须从工具目录的候选ref加载文字统计，实际核验预约标题。在收到工具回执之后、交回候选前调整目标。',
  '提议影响全部步骤，旧请求须被产品取消，不能有旧稿。必须拒绝提前交付、过期裁定和只保留下游的裁定。',
  '裁定保留底稿与同一主稿任务，撤销附录。底稿正文、原消息及版本不变，未重新派工。新请求带完整已验收底稿与新目标。',
  '恢复后第一请求即包含同一定义，零次重复检索和加载。先后各执行一次新标题、正文统计，所有调用均有成功回执且数值独立复算一致。',
  '末轮按实借重算数量与领先方向，引用出借单，逐字核对三行。未验收不得交付。验收后本机只写新版，重新登录复核任务、附件和文件。无外发与备份。',
]

const rows = csv.split('\n').slice(1).map(row => row.split(','))
const count = (col: number) => rows.reduce((sum, row) => sum + Number(row[col]), 0)
export const draft = ['# 第35周预约周报底稿',
  ...rows.map(([site, reserved, lent, r, l]) => site + '｜预约' + reserved + '册（' + r + '）｜实借' + lent + '册（' + l + '）'),
  '预约合计' + count(1) + '册。'].join('\n')
export const originalTitle = '# 第35周预约周报'
const title = '# 第35周实借周报'
const [high, low] = [...rows].sort((a, b) => Number(b[2]) - Number(a[2]))
const body = rows.map(row => row[0] + row[2] + '册（' + row[4] + '）').join('，') +
  '，合计' + count(2) + '册；' + high[0] + '比' + low[0] + '多' + (Number(high[2]) - Number(low[2])) + '册。'
export const final = [title, body, '字节数｜标题' + Buffer.byteLength(title) + '｜正文' + Buffer.byteLength(body)].join('\n')
export const material = { source, csv, initial, adjusted, assignment, edit, appendix, file, ids, draft, originalTitle, final, checks }
export function hashes() {
  const files = ['case.ts', 'run.ts', '../live-desk/bridge.ts', '../../wait-for-reply.ts', '../../review/bridge.ts',
    '../../../src/host/session.ts', '../../../src/host/desk.ts', '../../../src/host/intelligence.ts',
    '../../../src/app/projects/lifecycle.ts', '../../../src/app/automation/index.ts', '../../../src/harness/tools/catalog.ts',
    '../../../src/harness/tools/builtins.ts']
  return Object.fromEntries(files.map(name => [name, fingerprint(readFileSync(join(import.meta.dirname, name)))]))
}
