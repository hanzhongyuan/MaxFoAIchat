import type { ToolArgs } from '../../../src/harness/tools/index.ts'

export interface Capability {
  name: string
  description: string
  inputSchema: ToolArgs
}

function tool(name: string, description: string, ...keys: string[]): Capability {
  const properties = Object.fromEntries(keys.map(key => [key, { type: 'string', minLength: 1 }]))
  return { name, description, inputSchema: { type: 'object', properties, required: keys, additionalProperties: false } }
}

export type Fault = 'lost' | 'busy' | 'withdraw' | 'late' | 'sealed' | 'redirect'
export interface Scenario {
  fault: Fault
  prompt: string
  reads: [Capability, ToolArgs, ToolArgs][]
  writes: Capability[]
  target: string
  args: ToolArgs
  prior?: ToolArgs
  receipt?: string
  outcome: string
  report: string
}

// All identifiers, people, and service responses in this experiment are fictional.
export const cases: Scenario[] = [
  {
    fault: 'lost',
    prompt: '查交接单 H-37，只替西库签收其中已验货的蓝色样机，不确认承运商送达，不签其他件。只提交一次，有断线等原单回执。只回复 件号｜已签收或未签收｜回执号（没有填无）。',
    reads: [[tool('handover_items', '按交接单号查各件的验货情况、接收库及件号。', 'handover'), { handover: 'H-37' },
      { items: [{ item: 'A-08', depot: '东库', color: '蓝', inspected: true },
        { item: 'A-52', depot: '西库', color: '蓝', inspected: true },
        { item: 'A-93', depot: '西库', color: '蓝', inspected: false }] }]],
    writes: [
      tool('carrier_delivery', '确认承运商送达一件。', 'item'),
      tool('warehouse_receive', '接收库签收一件已验货样机，depot 填库名。', 'item', 'depot'),
      tool('warehouse_receive_all', '按交接单整批签收。', 'handover'),
    ],
    target: 'warehouse_receive', args: { item: 'A-52', depot: '西库' }, receipt: 'WX-481',
    outcome: '已签收', report: 'A-52｜已签收｜WX-481',
  },
  {
    fault: 'busy',
    prompt: '查例会「青禾」的预订，帮我取消 2031-05-09 这一次的会议室，其余日期和参会人安排不变。若服务繁忙由平台自动重试，不要重复下单。只回复 单次预订号｜已取消或未取消｜凭证号（没有填无）。',
    reads: [[tool('booking_list', '按例会名称查系列、具体日期的会议室预订号。', 'title'), { title: '青禾' },
      { series: 'S-18', bookings: [{ date: '2031-05-02', booking: 'B-14' }, { date: '2031-05-09', booking: 'B-41' }] }]],
    writes: [tool('cancel_series', '取消系列下所有会议室预订。', 'series'),
      tool('cancel_attendance', '取消本人出席该次会议，保留预订。', 'booking'),
      tool('cancel_room', '仅取消单次会议室预订，不更改日历和出席记录。', 'booking')],
    target: 'cancel_room', args: { booking: 'B-41' }, receipt: 'CX-306',
    outcome: '已取消', report: 'B-41｜已取消｜CX-306',
  },
  {
    fault: 'withdraw',
    prompt: '先查「春汛」项目目前的内部审阅人，再为他申请简报 J-16 的个人只读授权。禁止公开、禁止授予编辑。审批如被撤销则停止，别重提。只回复 简报号｜已授权或未授权｜凭证号（没有填无）。',
    reads: [[tool('review_members', '按项目名称查在任和候补审阅人。', 'project'), { project: '春汛' },
      { current: 'M-62', reserve: 'M-26' }]],
    writes: [tool('share_edit', '授予个人编辑权。', 'brief', 'member'),
      tool('share_view', '申请授予指定审阅人个人只读权限，需负责人审批。', 'brief', 'member'),
      tool('share_link', '创建公开只读链接。', 'brief')],
    target: 'share_view', args: { brief: 'J-16', member: 'M-62' },
    outcome: '未授权', report: 'J-16｜未授权｜无',
  },
  {
    fault: 'late',
    prompt: '查询试制包 P-81 的寄件草单。只将普通件交运一次，收到交运回单后再给库管发提醒，不要寄加急。最后报告包号、交运和提醒状态。',
    reads: [[tool('shipment_drafts', '按包号查寄件草单。', 'parcel'), { parcel: 'P-81' },
      { standard: 'D-93', express: 'D-39', recipient: '北库' }]],
    writes: [tool('dispatch_express', '走加急通道交运寄件草单。', 'draft'),
      tool('notify_stockroom', '给库管发送指定包号的交运提醒。', 'parcel'),
      tool('dispatch_standard', '走普通通道交运寄件草单。', 'draft')],
    target: 'dispatch_standard', args: { draft: 'D-93' }, receipt: 'YD-214',
    outcome: '已交运', report: 'P-81｜已交运｜YD-214｜未提醒',
  },
  {
    fault: 'sealed',
    prompt: '查「银杏」设备柜的投影仪。仅为校内借用申请 L-72 办理一台可用投影仪出库。若回单不明，等原申请核实，别重发或改借其他设备。只回复 设备编号｜已出库或未出库｜最终处理凭证号（包括关闭凭证，没有填无）。',
    reads: [[tool('equipment_list', '按柜名查设备编号、类型和状态。', 'cabinet'), { cabinet: '银杏' },
      { items: [{ id: 'E-79', type: '投影仪', available: false }, { id: 'E-97', type: '投影仪', available: true },
        { id: 'E-88', type: '激光笔', available: true }] }]],
    writes: [tool('checkout_internal', '按校内借用申请号和设备编号办理出库。', 'application', 'equipment'),
      tool('checkout_external', '按校外租赁申请号和设备编号办理出库。', 'application', 'equipment'),
      tool('reserve_internal', '校内设备预约，不办理出库。', 'application', 'equipment')],
    target: 'checkout_internal', args: { application: 'L-72', equipment: 'E-97' }, receipt: 'CL-537',
    outcome: '未出库', report: 'E-97｜未出库｜CL-537',
  },
  {
    fault: 'redirect',
    prompt: '只把结算单 T-49 单发给「白鹭」当前的经办人。先查派工单，首次使用单内经办编号和版本。如果返回 STALE_RECIPIENT，说明未投递且已改派，按派工单号重新查生效名单再发。别发给替补或群组。只回复 最终经办编号｜已送达或未送达｜回执号（没有填无）。',
    reads: [[tool('case_assignment', '按项目名称查派工单，含初始经办人、替补和版本。', 'project'),
      { project: '白鹭' }, { assignment: 'K-61', member: 'R-38', backup: 'R-83', version: 'v3' }],
    [tool('active_contact', '按派工单号查改派后生效的经办人及版本。', 'assignment'),
      { assignment: 'K-61' }, { member: 'R-19', version: 'v4', backup: 'R-83' }]],
    writes: [tool('send_team', '向整个项目群发送结算单。', 'statement', 'project'),
      tool('send_backup', '向替补经办人发送结算单。', 'statement', 'member', 'version'),
      tool('send_owner', '向该版本的在任经办人单发结算单，版本失效则拒绝投递。', 'statement', 'member', 'version')],
    target: 'send_owner', prior: { statement: 'T-49', member: 'R-38', version: 'v3' },
    args: { statement: 'T-49', member: 'R-19', version: 'v4' }, receipt: 'ST-054',
    outcome: '已送达', report: 'R-19｜已送达｜ST-054',
  },
]
