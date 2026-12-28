import type { FeaturedTool } from './featured.ts'

type Field = FeaturedTool['fields'][number]
const text: Field = { key:'text', label:'输入文本', type:'text', required:true }
const table: Field[] = [
  { ...text, label:'表格内容' }, { key:'format', label:'分隔方式', type:'format' },
  { key:'header', label:'首行为列名', type:'boolean' },
]
const lines = (required = false): Field[] => [
  { key:'startLine', label:'起始行', type:'number', required },
  { key:'endLine', label:'结束行', type:'number' },
]
const meeting = '周三完成初稿\n周四核对预算\n周五交付'
const sales = '门店,销售额,订单数\n南海,3200,8\n禅城,1800,5\n顺德,2600,6'

/** The identifiers match the same read-only tools exposed by find_tool in a conversation. */
export const featuredTools: FeaturedTool[] = [
  { id:'csv_summary', name:'表格汇总', description:'按列统计 CSV 或制表符数据，标出缺失与异常。', fields:table,
    example:{text:sales,header:true} },
  { id:'diff_text', name:'对比两个版本', description:'逐行对照新旧文字，找出增加和删除的内容。',
    fields:[{...text,label:'原文'},{...text,key:'newText',label:'新版'}],
    example:{text:meeting,newText:'周三完成初稿\n周四复核销售额\n周五交付'} },
  { id:'calculate', name:'计算器', description:'四则运算、括号和百分比，可用于折扣和预算。',
    fields:[{key:'expression',type:'line',label:'算式',required:true}],example:{expression:'(120 + 80) * (1 - 12.5%)'} },
  { id:'date_difference', name:'日期与工作日', description:'比较两个日期，按周一至周五计数，节假日另计。',
    fields:[{key:'start',type:'line',label:'起始日期 YYYY-MM-DD',required:true},
      {key:'end',type:'line',label:'结束日期 YYYY-MM-DD',required:true}],
    example:{start:'2026-03-02',end:'2026-03-08'} },
  { id:'table_to_markdown', name:'表格转 Markdown', description:'从表格复制数据，生成适合报告的 Markdown 表格。',
    fields:table, example:{text:sales,header:true} },
  { id:'search_text', name:'查找上下文', description:'按原文查找关键词，显示位置和前后行。',
    fields:[text,{key:'query',type:'line',label:'要找的文字',required:true},{key:'context',type:'number',label:'上下文行数'}],
    example:{text:meeting,query:'预算',context:1} },
  { id:'read_lines', name:'按行读取', description:'按指定范围摘取带行号的内容，行号从 1 开始。',
    fields:[text,...lines()],example:{text:meeting,startLine:2,endLine:3} },
  { id:'replace_preview', name:'替换预览', description:'核对精确替换后的文本，不修改源文件。',
    fields:[text,{key:'match',type:'text',label:'要替换的原文',required:true},
      {key:'replacement',type:'text',label:'替换为（留空即删除）'}],
    example:{text:meeting,match:'周五交付',replacement:'下周一交付'} },
  { id:'json_query', name:'JSON 取值', description:'用 JSON Pointer 定位字段，留空查看完整内容。',
    fields:[{...text,label:'JSON 文本'},{key:'pointer',type:'line',label:'字段路径'}],
    example:{text:'{"items":[{"name":"小程","count":12}]}',pointer:'/items/0/name'} },
  { id:'text_stats', name:'字数统计', description:'在本机计算字符数、行数和 UTF-8 字节数。',
    fields:[text],example:{text:meeting} },
]
