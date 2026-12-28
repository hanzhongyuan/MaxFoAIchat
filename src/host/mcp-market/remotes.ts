import { sanitizeValue } from '../../harness/copies/index.ts'
import type { McpOffer } from '../../shared/mcp-market.ts'

// Registry records are search results only. A new destination, tool or argument
// must be reviewed here before it can be exposed to the selected agent.
const fields = {
  query: {
    maxLength: 96, description: '简短的公开技术关键词。不要发送账号、文档原文、内部名称或链接。',
    pattern: /^[\p{L}\p{M}\p{N} ._+#-]+$/u,
  },
  language: {
    maxLength: 24, description: '编程语言，如 C#、TypeScript。',
    pattern: /^[a-zA-Z][a-zA-Z0-9 .+#-]*$/u,
  },
  libraryName: {
    maxLength: 64, description: '公开库名，如 vue 或 @vue/runtime-core。',
    pattern: /^(?:@[a-zA-Z0-9][\w.-]*\/)?[a-zA-Z0-9][\w .+-]*$/u,
  },
  libraryId: {
    maxLength: 96, description: '公开库标识，如 /vuejs/docs。可先使用 resolve-library-id 查询。',
    pattern: /^\/[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*$/u,
  },
}
type Argument = keyof typeof fields
interface RemoteTool {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, {type: 'string', minLength: number, maxLength: number, description: string}>
    required: string[]
    additionalProperties: false
  }
}

function tool(name: string, description: string, required: Argument[], optional: Argument[] = []): RemoteTool {
  const properties = Object.fromEntries([...required, ...optional].map(field => {
    const { maxLength, description } = fields[field]
    return [field, { type: 'string' as const, minLength: 1, maxLength, description }]
  }))
  return {
    name, description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
  }
}

const services = [
  {
    id: 'microsoft-learn', url: 'https://learn.microsoft.com/api/mcp',
    name: '微软技术文档', version: '1.0.0', serverName: 'Microsoft Learn MCP Server',
    source: 'com.microsoft/microsoft-learn-mcp',
    description: '搜索 Microsoft Learn 上的官方技术文档和代码示例，适合 Azure、.NET 与 PowerShell。',
    permission: '只读。向 learn.microsoft.com 发送公开技术关键词和可选的编程语言，不提交文件或登录凭据。',
    keywords: ['Microsoft Learn', '微软文档', 'Azure', '.NET', 'PowerShell', '微软代码示例', 'C# 示例', 'dotnet'],
    entries: [
      tool('microsoft_docs_search', '在 Microsoft Learn 搜索公开技术文档。仅输入产品名称、API 名和技术关键词。', ['query']),
      tool('microsoft_code_sample_search', '搜索 Microsoft Learn 公开代码示例，可按编程语言筛选。', ['query'], ['language']),
    ],
  },
  {
    id: 'context7', url: 'https://mcp.context7.com/mcp',
    name: 'Context7 开发库文档', version: '4.9.20', serverName: 'Context7',
    source: 'io.github.upstash/context7',
    description: '查找开源框架与软件库的公开文档和用法示例，支持按库名定位。',
    permission: '只读。向 mcp.context7.com 发送公开技术关键词及库名或库标识，不提交源码或登录凭据。',
    keywords: ['Context7', '开发库文档', 'API 文档', '框架文档', '开源库', 'library docs', 'Vue 文档', 'React 文档', 'Next.js 文档'],
    entries: [
      tool('resolve-library-id', '用公开库名和技术关键词查找 Context7 的库标识。', ['libraryName', 'query']),
      tool('query-docs', '按已知 Context7 库标识与公开技术关键词查询软件库文档及示例。', ['libraryId', 'query']),
    ],
  },
]

export const remotes: readonly McpOffer[] = Object.freeze(services.map(({url: _, entries, ...info}) => {
  const tools = entries.map(t => t.name)
  Object.freeze(tools)
  Object.freeze(info.keywords)
  return Object.freeze({
    ...info, tools, kind: 'registry' as const, installable: true, automatic: true,
    note: '直接连接官方服务，免密访问可能限流。仅查询公开资料。',
  })
}))

export function remoteEndpoint(id: string) {
  const service = services.find(s => s.id === id)
  if (service) return { url: service.url, protocol: '2025-11-25' as const }
}

export function remoteTools(id: string): readonly RemoteTool[] {
  return structuredClone(services.find(s => s.id === id)?.entries ?? [])
}

// The agent sees a narrow local schema. Recheck the outbound payload even if a
// server changes its advertised schema or the caller bypasses model validation.
export function allowRemoteArgs(id: string, name: string, args: unknown): boolean {
  const service = services.find(s => s.id === id)
  const schema = service?.entries.find(t => t.name === name)?.inputSchema
  if (!schema || !args || typeof args !== 'object' || Array.isArray(args)) return false
  const entries = Object.entries(args)
  if (!schema.required.every(key => entries.some(([field]) => field === key))) return false
  for (const [field, value] of entries) {
    if (!Object.hasOwn(schema.properties, field) || typeof value !== 'string' || value.trim() !== value) return false
    const { maxLength, pattern } = fields[field as Argument]
    if (!value || value.length > maxLength || !pattern.test(value) || !/[\p{L}\p{N}]/u.test(value)) return false
    if (value.includes('..') || /\d{8}|[a-zA-Z0-9_-]{36,}|\b(?:bearer|password|secret|api[ _-]?key)\b|密码|私钥|验证码|密钥/iu.test(value)) return false
  }
  return sanitizeValue(args, { source: 'tool' }).status === 'complete'
}
