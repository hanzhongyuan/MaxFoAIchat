export interface CopyContext {
  scope: { conversationId:string, taskId:string, actorId:string }
  account:string
  title:string
  actor:string
  workspace?:string
  retention:number
}

export interface CopyRetention {
  expected: string
  days: number | null
  defaultDays: number
  endedAt?: number
  expiresAt?: number
}

// Keep the renderer projection separate from the Node archive and its store.
interface CopyRange {unit:'line', from:number, to:number}
export interface CopyRef {
  id:string
  taskId:string
  actorId:string
  accountId:string
  sourceId:string
  source:string
  sync:'text'|'reference'|'local'
  version:string
  step:number
  range?:CopyRange
  createdAt:number
  expiresAt?:number
}

export interface CopyResult {
  ref?:CopyRef
  status:keyof typeof statusText
  coverage?:'complete'|'partial'|'restricted'
  text?:string
  gaps?:{line?:number}[]
}
export type CopyPageItem = CopyRef & Pick<CopyResult,'status'|'coverage'>

export interface Coverage {
  sourceId:string
  version:string
  requested:CopyRange
  missing:CopyRange[]
  complete:boolean
}

export const statusText = {
  local:'本机已保存', synced:'已同步', restricted:'内容受限', reference:'仅有引用', missing:'正文缺失',
  'needs-original':'需另行提供匹配版本的原件', original:'原件可用', 'wrong-version':'版本不匹配',
  deleted:'副本已删除', expired:'副本已过期', revoked:'访问权已撤销', unavailable:'副本不可用',
}

export function lines({from,to}: Pick<CopyRange,'from'|'to'>) {
  return '第 ' + (from===to ? from : from+'–'+to) + ' 行'
}

export function affectedLines(result: CopyResult) {
  const range = result.ref?.range
  if (range?.unit!=='line') return ''
  const missing = new Set<number>()
  for (const {line} of result.gaps ?? []) {
    if (line && line>0 && range.from+line-1<=range.to) missing.add(range.from+line-1)
  }
  if (!missing.size) return ''
  return '第 ' + [...missing].slice(0,6).join('、') + (missing.size>6?' 等行':' 行')
}

export function sourceName(copy: CopyRef) {
  if (copy.range?.unit==='line') return '工作区文字 · '+lines(copy.range)
  if (copy.source==='text' && copy.step===1) return '任务输入'
  if (copy.source==='text' && copy.step===2) return '任务答复'
  return '任务材料'
}

export function pathError(path: string) {
  if (!path) return ''
  if (path.split(/[\\/]/).some(part=>!part || part.startsWith('.') || /[<>:"|?*\u0000-\u001f]|[ .]$/u.test(part))) {
    return '请使用工作区内的相对路径，不能指定隐藏文件或上级目录。'
  }
  return /\.(?:txt|md|markdown|csv)$/i.test(path) ? '' : '仅支持 TXT、Markdown 或 CSV 文件。'
}
