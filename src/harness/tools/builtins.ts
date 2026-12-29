import { harnessFunction } from '../parts/index.ts'
import type { Tool, ToolExecutionContext } from './types.ts'

function builtinCreateTextStats(): Tool {
  return {
    name: 'text_stats',
    description: '统计输入文本的字符、行数和 UTF-8 字节数。只在本地计算。',
    service: 'local.text',
    bindingRef: 'local.text.stats',
    version: '1.0.0',
    effect: 'read',
    inputSchema: {
      type: 'object', properties: { text: { type: 'string', maxLength: 2_000_000 } },
      required: ['text'], additionalProperties: false,
    },
    execute({ text }) {
      const value = String(text)
      return { output: {
        characters: Array.from(value).length,
        lines: value ? value.split(/\r\n|\r|\n/).length : 0,
        bytes: Buffer.byteLength(value, 'utf8'),
      } }
    },
  }
}

export interface TextReader {
  /** Resolve an immutable, authorized logical name against the caller's workspace view. */
  read: (path: string, ctx: ToolExecutionContext) => string | Promise<string>
  bindingRef?: string
  maxBytes?: number
}

function builtinCreateTextReader(reader: TextReader): Tool {
  const maxBytes = reader.maxBytes ?? 2_000_000
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError('Invalid text size')
  return {
    name: 'read_text',
    description: '读取当前任务获准的文本文件，使用相对于工作区的路径。',
    service: 'local.workspace',
    bindingRef: reader.bindingRef ?? 'local.workspace.view',
    version: '1.0.0',
    effect: 'read',
    inputSchema: {
      type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 1024 } },
      required: ['path'], additionalProperties: false,
    },
    async execute(args, ctx) {
      const path = String(args.path)
      const parts = path.split('/')
      if (parts.some(part => !part || /[\\:*?"<>|\u0000-\u001f]|[. ]$/u.test(part) ||
          /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))) {
        return { outcome: 'not_started', code: 'INVALID_PATH' }
      }
      // The workspace adapter owns the actual object handle and must check the binding again.
      const text = await reader.read(path, ctx)
      if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maxBytes) {
        return { outcome: 'not_started', code: 'INVALID_SIZE' }
      }
      return { output: text }
    },
  }
}

export const createTextStats = harnessFunction('createTextStats', builtinCreateTextStats, import.meta.url)
export const createTextReader = harnessFunction('createTextReader', builtinCreateTextReader, import.meta.url)
