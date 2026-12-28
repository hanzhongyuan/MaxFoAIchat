import { randomUUID } from 'node:crypto'
import { SqliteStore } from '../../kernel/store/index.ts'
import { createTextStats, ToolManager, type Tool, type ToolArgs } from '../../harness/tools/index.ts'
import { featuredSkills } from '../../shared/featured-skills.ts'
import { calculateTools } from './calculate.ts'
import { dataTools } from './data.ts'
import { textTools } from './text.ts'
import { UserError } from '../http.ts'
import type { PublicSkills } from './public-skills.ts'

export const localTools = (): Tool[] => [...calculateTools(), ...dataTools(), ...textTools()]

const errors: Record<string, string> = {
  DIVISION_BY_ZERO: '除数不能为零', INVALID_DATE: '请填写有效的日期，格式为 YYYY-MM-DD',
  EXPRESSION_TOO_COMPLEX: '算式太复杂，请拆分计算', INVALID_EXPRESSION: '请检查算式中的数字、括号和运算符',
  NUMBER_PRECISION_LIMIT: '数值精度超出支持范围', RESULT_OUT_OF_RANGE: '结果超出支持范围',
  AMBIGUOUS_MATCH: '找到多处匹配，请补充前后文字以确定唯一位置', MATCH_NOT_FOUND: '在原文中找不到要替换的文字',
  INVALID_LINE_RANGE: '请核对起止行号和原文长度', DIFF_TOO_COMPLEX: '差异过多，请分段对照',
  INVALID_JSON: 'JSON 格式有误，请核对引号、逗号和括号', JSON_DUPLICATE_KEY: 'JSON 对象中存在重名字段',
  JSON_POINTER_NOT_FOUND: '没有找到指定的 JSON 字段', INVALID_JSON_POINTER: '请输入以 / 开头的 JSON 路径，或留空',
  INVALID_ARRAY_INDEX: '请使用从 0 开始的数组下标', INVALID_SIZE: '输入太长，请分段处理',
  JSON_TOO_DEEP: 'JSON 嵌套过深，请缩小到 48 层以内', NUMBER_OUT_OF_RANGE: '数字超出可准确表示的范围，请改用字符串',
  TABLE_EMPTY: '没有可读取的表格内容', TABLE_TOO_MANY_ROWS: '行数过多，请分批处理',
  TABLE_TOO_MANY_COLUMNS: '列数过多，请分批处理', TEXT_OUTPUT_LIMIT: '结果太长，请缩小范围',
  OUTPUT_TOO_LARGE: '结果太长，请缩小范围', CSV_SUM_OUT_OF_RANGE: '合计数值太大，无法准确表示',
}

/** Use the same schemas, validators and handlers as a model call. A manual preview is
 * deliberately ephemeral and cannot enter conversations, audits, or the account tool ledger. */
export async function tryTool(name: string, args: ToolArgs, signal: AbortSignal) {
  const tool = [createTextStats(), ...localTools()].find(t => t.name === name)
  if (!tool || tool.effect !== 'read') throw new UserError('请从精选工具中选择')
  const db = new SqliteStore()
  try {
    const tools = new ToolManager(db, { maxRetries: 0, authorize: (_, t) => t.name === name && t.effect === 'read' })
    const ref = tools.register(tool)
    const result = await tools.execute({ actorId:'preview', taskId:randomUUID(), runId:randomUUID(), main:true, signal },
      {id:randomUUID(), ref, args})
    if (result.status !== 'succeeded') {
      const code = result.reason ?? ''
      const line = /^TABLE_INVALID_(?:HEADER|ROW)_LINE_(\d+)$/.exec(code)
      throw new UserError(line ? '请核对表格第 ' + line[1] + ' 行的引号和分隔符'
        : errors[code] ?? '请核对输入格式、长度和参数范围')
    }
    return result.output
  } finally { db.close() }
}

/** Local matches can be used as text guidance. A public result is a reference,
 * never a new tool, a grant, an instruction or a silently activated skill. */
export function skillFinder(source: PublicSkills, allowed: (key: string) => boolean = () => true): Tool {
  const enabled = () => allowed('skills') && allowed('tool:find_skill')
  const unavailable = () => ({output:{source:'本机精选',matches:[],usage:'该智能体未启用此项能力，请核对技能设置。'}})
  return {
    name:'find_skill', service:'maxfo.featured', bindingRef:'maxfo.featured.find_skill', version:'1.0.0', effect:'read',
    description:'按关键词查找适合当前工作的技能、模板和操作方法。先查精选，无匹配时读取公开技能目录，在本机匹配。可指定 online 查公开目录。Skill search.',
    inputSchema:{
      type:'object', properties:{ query:{type:'string',minLength:1,maxLength:120,pattern:'\\S'}, online:{type:'boolean'} },
      required:['query'], additionalProperties:false,
    },
    async execute(args, ctx) {
      if (!enabled()) return unavailable()
      const query = String(args.query).trim().toLowerCase()
      if (!args.online) {
        const local = featuredSkills.filter(item =>
          [item.id,item.name,...item.keywords].some(value => {
            const key = value.toLowerCase()
            return key === query || query.length >= 2 && (key.includes(query) || query.includes(key))
          }))
        if (local.length) {
          // A disabled catalogue match is not a miss that permits a network lookup.
          const visible = local.filter(item => allowed('featured:' + item.id))
          if (!visible.length) return unavailable()
          return {output:{source:'本机精选', matches:visible.slice(0,3).map(({name,description,instructions})=>
            ({name,description,instructions}))}}
        }
      }
      if (!allowed('onlineSkills')) return unavailable()
      const page = await source.search(query,false,ctx.signal)
      ctx.signal.throwIfAborted()
      if (!enabled() || !allowed('onlineSkills')) return unavailable()
      if (!page.sources.length && !page.unavailable.length) return {output:{
        source:'公开技能目录',matches:[],usage:'公开技能来源已停用，请在设置中启用后重试。'}}
      return {output:{source:'公开技能目录',cached:page.cached,unavailable:page.unavailable,
        matches:page.items.filter(item=>source.permit(item.id)).slice(0,5)
        .map(({name,source,url,version})=>({name,source,url,version})),
        usage:'仅为目录结果。请在技能库的「联网查找」里预览原文和依赖，确认后保存为草稿并试跑。'}}
    },
  }
}
