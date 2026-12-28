export const modes = {
  dynamic: '动态提议，逐笔审批',
  fixed: '固定内容，单次审批',
  suggest: '只生成建议',
  notify: '仅事后通知',
}
export const filters = {
  allow: '按批准内容放行',
  change: '模拟更换收件人',
  edit: '模拟修改正文',
  deny: '终止本次操作',
}
export const labels = {
  approval: '待批准', approved: '已批准，待模拟发送', unknown: '待核对回执',
  cancelled: '已取消', blocked: '已拦截', succeeded: '模拟发送成功', suggested: '仅建议',
}

export interface Draft {
  sender: 'A' | 'B'
  recipient: string
  title: string
  version: string
  text: string
  mode: keyof typeof modes
  filter: keyof typeof filters
  interrupt: boolean
}
export interface Item extends Draft {
  id: string
  digest: string
  status: keyof typeof labels
  createdAt: number
  attempts: number | null
  approvedUntil?: number
  reason?: string
  receipt?: string
}
export interface View { simulated: true, sender: Draft['sender'], items: Item[] }

/** Never treat a draft, an approval or a missing receipt as proof of delivery. */
export function readView(result: unknown): View {
  const data = result as View | undefined
  if (data?.simulated !== true || !['A','B'].includes(data.sender) || !Array.isArray(data.items)
    || data.items.some(item => !item?.id || !item.digest || !Object.hasOwn(labels, item.status)
      || !['A','B'].includes(item.sender) || !Number.isFinite(item.createdAt)
      || (item.status !== 'unknown' && !Number.isSafeInteger(item.attempts))
      || !Object.hasOwn(modes, item.mode) || !Object.hasOwn(filters, item.filter)
      || (item.status === 'succeeded' && (item.attempts !== 1 || !item.receipt?.startsWith('SIM-')))
      || (item.status === 'approved' && !Number.isFinite(item.approvedUntil)))) {
    throw new Error('未取得完整的本机模拟记录，请重新读取。')
  }
  return data
}
