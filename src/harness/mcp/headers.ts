import { McpError, record } from './types.ts'
import type { ToolArgs } from '../tools/types.ts'

export interface HeaderField {
  path: string[]
  name: string
  type: 'integer' | 'string' | 'boolean'
}

/** 2026-07-28 Streamable HTTP mirrors selected metadata and primitive properties into headers. */
export function encoded(value: string) {
  return /^[\x20-\x7e\t]*$/.test(value) && value.trim() === value &&
    !(value.startsWith('=?base64?') && value.endsWith('?='))
    ? value : '=?base64?' + Buffer.from(value, 'utf8').toString('base64') + '?='
}

export function extractSchema(source: ToolArgs, mirror: boolean) {
  const schema = structuredClone(source)
  const fields: HeaderField[] = []
  const names = new Set<string>()
  const visit = (node: unknown, path?: string[], depth = 0) => {
    if (depth > 64) throw new McpError('INVALID_SCHEMA')
    if (Array.isArray(node)) {
      for (const child of node) visit(child, undefined, depth + 1)
      return
    }
    if (!record(node)) return
    if (Object.hasOwn(node, 'x-mcp-header')) {
      const name = node['x-mcp-header']
      const type = node.type
      delete node['x-mcp-header']
      if (mirror) {
        if (!path?.length || typeof name !== 'string' || !/^[\w!#$%&'*+.^\x60|~-]+$/.test(name) ||
            names.has(name.toLowerCase()) || (type !== 'integer' && type !== 'string' && type !== 'boolean')) {
          throw new McpError('INVALID_HEADER')
        }
        fields.push({ name, type, path })
        names.add(name.toLowerCase())
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === 'properties' && path && record(child)) {
        for (const [field, value] of Object.entries(child)) visit(value, [...path, field], depth + 1)
      } else visit(child, undefined, depth + 1)
    }
  }
  visit(schema, [])
  return { schema, fields }
}

export function prepareHeaders(headers: Headers, fields: readonly HeaderField[], args: unknown) {
  for (const field of fields) {
    let value: unknown = args
    for (const key of field.path) {
      if (!record(value) || !Object.hasOwn(value, key)) { value = undefined; break }
      value = value[key]
    }
    if (value === undefined) continue
    if (field.type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== field.type) {
      throw new McpError('INVALID_ARGUMENTS')
    }
    headers.set('Mcp-Param-' + field.name, encoded(String(value)))
  }
}
