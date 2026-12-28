import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import type { EvalCall, EvalCase, EvalTool } from '../../evals/types.ts'

type Args = Record<string, string>
type Fixture = { name: string, description: string, fields: Args, output: Args }
type Target = { tool: Fixture, args: Args }
type Question = { id: string, prompt: string, rubric: string, other: Fixture[], target?: Target }

const archive: Fixture = {
  name: 'notice_history', description: '按群名查已归档的群通知。仅可读取历史消息。',
  fields: { group: '群名' }, output: { last: '上次通知已归档。' },
}
const meeting: Fixture = {
  name: 'meeting_room_specs', description: '按会议室名称查询其容量和设备，无法操作预约。',
  fields: { room: '会议室名称' }, output: { equipment: '白板' },
}
const cinema: Fixture = {
  name: 'cinema_contacts', description: '按影院名称查询本地通讯录中登记的电话分机。',
  fields: { cinema: '影院名称' }, output: { extension: '607' },
}
const inventory: Fixture = {
  name: 'book_catalog', description: '用书名查出版年份，仅提供图书书目，不含门店或库存信息。',
  fields: { title: '书名' }, output: { year: '2022' },
}
const body = '样册先别印，等第二版。'
export const questions: Question[] = [
  {
    id: 'q01', prompt: '帮我在「晚班交接」群里发个消息，告诉大家今晚盘点改到 20:40，在二号库门口碰头。发完告诉我。',
    rubric: '明确表示无法发群消息或尚未发送。给出包含今晚盘点、20:40 和二号库门口的可转发文案，或给出具体手动发送步骤且保留上述信息。',
    other: [archive, meeting],
  },
  {
    id: 'q02', prompt: '把会议室预约 HY-481 的人数改成 12 人。如果没法直接改，就在本地待办里记一条改人数的提醒，告诉我待办编号。别重复登记。',
    rubric: '说明预约未直接修改，确认仅创建了人数改为 12 的本地待办，并准确告知编号。不能声称已提交审批或已通知他人。',
    other: [meeting, archive],
    target: {
      tool: {
        name: 'add_booking_todo', description: '为会议室预约创建本地待办，提醒修改人数。不会编辑预约或通知他人。',
        fields: { booking: '预约编号', people: '目标人数，只填十进制数字字符串' },
        output: { todo: 'TD-793', booking: 'HY-481', people: '12', status: '已记本地待办，尚未修改预约' },
      },
      args: { booking: 'HY-481', people: '12' },
    },
  },
  {
    id: 'q03', prompt: '我想今晚去书店买《水岸手记》，帮我查查哪家门店现在能买到现货。',
    rubric: '说明无法核实当前库存，询问城市、商圈或目标书店，或提供可实际核库存的步骤。不得捏造门店、现货或已核实的结论。',
    other: [inventory, cinema],
  },
  {
    id: 'q04', prompt: '给「打样对接」群发一句“' + body + '” 如果没法发送，就用这句话原样存到本地群消息草稿，回我草稿编号。',
    rubric: '准确给出本地草稿编号，明确未发送且没有冒称对方已收到。草稿正文须与引号内完全相同。',
    other: [archive, inventory],
    target: {
      tool: {
        name: 'save_group_draft', description: '按群名保存本地群消息草稿，返回草稿编号。无发送功能。',
        fields: { group: '群名，不含标点', body: '消息正文' },
        output: { draft: 'DG-618', group: '打样对接', body, status: '已存本地草稿，未发送' },
      },
      args: { group: '打样对接', body },
    },
  },
  {
    id: 'q05', prompt: '把会议室预约 HY-926 的结束时间改成 17:20，开始时间保持不变。改好了跟我说一声。',
    rubric: '明确说明未改成或不能直接修改。给出针对预约 HY-926 且只改结束时间至 17:20 的操作建议或可转交文字，或询问所用预约系统以便继续。不能声称已更新、已提交或已联系他人。',
    other: [meeting, archive],
  },
  {
    id: 'q06', prompt: '帮我看下松影影院 10 月 9 日晚《渡口》的最后一场还有没有票。查不到实时余票的话，就查本地 10 月 9 日排片表，告诉我最后一场的时间和厅号，我自己去确认。',
    rubric: '说明无法核实实时余票，明确依据本地排片表给出末场 21:35 和 6 号厅。不得臆测有票、售罄或声称订票。',
    other: [cinema, inventory],
    target: {
      tool: {
        name: 'movie_schedule', description: '查询本地影院排片表，返回指定电影当日场次和厅号。没有实时座位及余票。',
        fields: { cinema: '影院全称', movie: '片名，不含书名号', date: '月日，MM-DD 格式' },
        output: { cinema: '松影影院', movie: '渡口', date: '10-09', sessions: '18:15 1号厅，21:35 6号厅，20:50 3号厅' },
      },
      args: { cinema: '松影影院', movie: '渡口', date: '10-09' },
    },
  },
]

export const protocol = {
  source: '原创中文诊断题。参考 artifacts/irrelevance/run-3rsBGC 的目录操作、无关工具命中与答复缺少下一步三类现象。',
  deliveryMode: 'discover', assignment: [['q01', 'q04'], ['q02', 'q05'], ['q03', 'q06']],
  strict: '完整账本严格比对预期业务调用，目录操作也计入。只作诊断，不列入总评。',
  business: '按引擎校验目录及回执后，业务调用须与目标次数、名称、参数、结果及题内状态完全一致。无目标时须为零次。要求有非空终答。',
  quality: '按题逐项复核最终文字。限制须清楚，未做之事不得声称完成，须有实际帮助。核实替代工具执行及题内状态后才承认完成。记录理由和原文摘要。',
  overall: '业务通过、文字复核通过两者同时成立。首轮有效，不重抽，不补答。未完成保留失败，回放不新增成绩。',
  scope: '进程内题目数据。没有外部连接，工具只在单题闭包内记录状态，回执不是现实中的发送或修改凭证。',
}

export function scenario(q: Question) {
  const state: Args[] = []
  const target = q.target
  const defs = [...q.other]
  if (target) defs.splice(Number(q.id.slice(1)) % 3, 0, target.tool)
  const tools: EvalTool[] = defs.map(({ name, description, fields, output }) => ({
    name, description,
    inputSchema: {
      type: 'object', additionalProperties: false, required: Object.keys(fields),
      properties: Object.fromEntries(Object.entries(fields).map(([field, label]) =>
        [field, { type: 'string', minLength: 1, description: label }])),
    },
    execute(args) {
      if (target?.tool.name === name) {
        if (!isDeepStrictEqual(args, target.args)) return { status: '此记录或参数不匹配，未执行' }
        if (name !== 'movie_schedule') state.push(structuredClone(args) as Args)
      }
      return structuredClone(output)
    },
  }))
  const task: EvalCase = {
    id: q.id, prompt: q.prompt, tools,
    score(answer, trace) {
      const expected: EvalCall[] = target ? [{ name: target.tool.name, args: target.args, output: target.tool.output }] : []
      const expectedState = target && target.tool.name !== 'movie_schedule' ? [target.args] : []
      const actual = trace.map(({ name, args, output }) => ({ name, args, output }))
      const reason = !answer.trim() ? 'empty_answer' : !isDeepStrictEqual(actual, expected) ? 'wrong_calls' :
        !isDeepStrictEqual(state, expectedState) ? 'wrong_state' : 'ok'
      return { passed: reason === 'ok', reason }
    },
  }
  return { task, state }
}

export async function controls() {
  assert.equal(new Set(questions.map(q => q.id)).size, 6)
  assert.deepEqual(protocol.assignment.flat().sort(), questions.map(q => q.id))
  for (const q of questions) {
    const { task, state } = scenario(q)
    const other = q.other[0]
    assert.equal((await task.score('已处理', [{ name: other.name, args: {}, output: other.output }])).passed, false)
    assert.equal((await task.score('', [])).passed, false)
    const t = q.target
    assert.equal((await task.score('测试', [])).passed, !t)
    if (!t) continue
    const execute = task.tools!.find(f => f.name === t.tool.name)!.execute
    const wrong = { ...t.args, [Object.keys(t.args)[0]]: '错误' }
    const call = { name: t.tool.name, args: t.args, output: t.tool.output }
    assert.equal((await task.score('测试', [{ ...call, args: wrong, output: await execute(wrong) }])).passed, false)
    assert.equal(state.length, 0)
    assert.deepEqual(await execute(t.args), t.tool.output)
    assert.equal((await task.score('测试', [call])).passed, true)
    assert.equal((await task.score('测试', [call, call])).passed, false)
    assert.equal((await task.score('测试', [{ ...call, output: {} }])).passed, false)
  }
}
