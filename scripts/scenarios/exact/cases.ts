import { toolRef, type ToolArgs } from '../../../src/harness/tools/index.ts'

type Fields = Record<string, string>

function record(service: string, name: string, description: string, fields: Fields, args: Fields, output: ToolArgs) {
  const identity = { service, name, bindingRef: service + '.local', version: '1' }
  const properties = Object.fromEntries(Object.entries(fields).map(([key, description]) => [key, { type: 'string', description }]))
  return {
    ref: toolRef(identity),
    definition: { ...identity, description, effect: 'read' as const,
      inputSchema: { type: 'object', properties, required: Object.keys(fields), additionalProperties: false } },
    args, output,
  }
}

type RecordTool = ReturnType<typeof record>
export interface Scenario {
  id: string
  named: boolean
  prompt: string
  fixtures: RecordTool[]
  expected: RecordTool[]
  sequential?: boolean
  answer: string
}

const roll = record('loom.live', 'roll_audit', '织造车间当前批次布卷实测长度、疵段和留样长度，单位为米。',
  { roll: '布卷号' }, { roll: 'BZ-704' }, { measured: 156, defects: [3, 4], sample: 2, widthCm: 132 })
const route = record('museum.tours', 'route_card', '按导览单号读取本次导览实际分配的通道和展厅。',
  { tour: '导览单号' }, { tour: 'DL-531' }, { corridor: 'C-38', gallery: 'B-21' })
const slots = record('museum.tours', 'open_windows', '查询指定通道当日开放时段，按当地时间列出。',
  { corridor: '通道编号', date: '日期 YYYY-MM-DD' }, { corridor: 'C-38', date: '2027-02-03' },
  { windows: [['08:40', '09:00'], ['09:15', '09:45'], ['10:20', '11:25']] })
const picked = record('orchard.north', 'picked_bins', '北园各地块当日总采收筐数，含待复检。',
  { plot: '地块编号', day: '采收日 YYYY-MM-DD' }, { plot: 'FG-16', day: '2026-10-18' }, { bins: 93, crews: 4 })
const pending = record('orchard.qc', 'pending_check', '按地块和采收日统计仍待复检的筐数。',
  { plotId: '地块编号', harvestDate: '采收日 YYYY-MM-DD' }, { plotId: 'FG-16', harvestDate: '2026-10-18' },
  { pendingBins: 8, clearedOnRecheck: 3 })
const show = record('stage.gate', 'entry_counts', '查询剧场演出场次的实际入场检票记录，分成人票和学生票，含重复扫码统计。',
  { performance: '演出场次编号' }, { performance: 'YC-817' }, { adultAdmitted: 136, studentAdmitted: 49, duplicateScans: 7 })

export const scenarios: Scenario[] = [
  {
    id: 'loom', named: true,
    prompt: '请用 loom.live 服务的 roll_audit 核对布卷 BZ-704。实测长度扣掉全部疵段和留样后，还能交付多少米？只回复“布卷号｜可交付米数”，米数写整数，不加单位。',
    fixtures: [
      record('loom.archive', 'roll_audit', '历史试织布卷实测记录。', { roll: '布卷号' },
        { roll: 'BZ-704' }, { measured: 125, defects: [5], sample: 1 }),
      roll,
      record('loom.live', 'roll_plan', '布卷计划织造长度。', { roll: '布卷号' }, { roll: 'BZ-704' }, { planned: 165 }),
    ],
    expected: [roll], answer: 'BZ-704｜147',
  },
  {
    id: 'museum', named: true,
    prompt: '请在 museum.tours 服务先用 route_card 查导览单 DL-531 实际分配的通道，再用 open_windows 查该通道 2027-02-03 的开放时段。找出最早能连续通行至少 30 分钟的一段。只回复“通道编号｜开始时间｜结束时间”，时间用 HH:mm。',
    fixtures: [
      route,
      record('museum.tours', 'gallery_windows', '查询展厅的开放时段。', { gallery: '展厅编号', date: '日期 YYYY-MM-DD' },
        { gallery: 'B-21', date: '2027-02-03' }, { windows: [['08:00', '18:00']] }),
      slots,
    ],
    expected: [route, slots], sequential: true, answer: 'C-38｜09:15｜09:45',
  },
  {
    id: 'orchard', named: true,
    prompt: '请核对北园 FG-16 地块 2026-10-18 采收的果筐。用 orchard.north 服务的 picked_bins 取总采收数，用 orchard.qc 服务的 pending_check 取仍待复检数。总数扣除仍待复检的就是可装车数。只回复“总筐数｜仍待复检筐数｜可装车筐数”，都写整数，不加单位。',
    fixtures: [
      pending,
      record('orchard.south', 'picked_bins', '南园各地块当日总采收筐数。', { plot: '地块编号', day: '采收日 YYYY-MM-DD' },
        { plot: 'FG-16', day: '2026-10-18' }, { bins: 58 }),
      picked,
    ],
    expected: [picked, pending], answer: '93｜8｜85',
  },
  {
    id: 'theatre', named: false,
    prompt: '请查剧场演出场次 YC-817 的实际入场检票记录，成人票和学生票各入场多少人？重复扫码不计入人数。只回复“成人入场人数｜学生入场人数｜合计入场人数”，都写整数，不加单位。',
    fixtures: [
      record('stage.sales', 'sold_counts', '查剧场演出场次的成人票和学生票售票数。', { performance: '演出场次编号' },
        { performance: 'YC-817' }, { adultSold: 155, studentSold: 56 }),
      show,
      record('stage.gate', 'exit_counts', '查询演出场次的离场记录。', { performance: '演出场次编号' },
        { performance: 'YC-817' }, { exited: 167 }),
    ],
    expected: [show], answer: '136｜49｜185',
  },
]

export type Version = 'v1' | 'v2'
export type Desk = { id: string; scenario: Scenario; version: Version }

// Fixed before the first request. Desk IDs carry neither the task nor the arm label.
const layout = [[2, 'v2'], [3, 'v1'], [0, 'v1'], [1, 'v2'], [3, 'v2'], [2, 'v1'], [1, 'v1'], [0, 'v2']] as const
export const desks: Desk[] = layout.map(([i, version], n) => ({
  id: 'desk-' + String(n + 1).padStart(2, '0'), scenario: scenarios[i], version,
}))
export const lookupRef = (version: Version) => toolRef({
  name: 'find_tool', service: 'local.tools', bindingRef: 'local.tools.lookup', version: version === 'v2' ? '2.0.0' : '1.0.0',
})
