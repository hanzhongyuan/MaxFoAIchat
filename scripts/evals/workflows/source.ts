import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const revision = 'c8571d7854316d2e1c5f288e59fe1e34e53f6dd1'
export const ids = ['W01', 'W02', 'W03', 'W04', 'W05', 'W06', 'W07', 'W08'] as const
export type Id = typeof ids[number]

const root = 'tool_sandbox/scenarios/'
export const sources = {
  tasks: { path: root + 'multiple_tool_call_scenarios.py', bytes: 265_184,
    sha256: 'e2d351bebf9afec76d37263b02544120c78b687f4dd4501ab0a4b6c981ce1ff3' },
  base: { path: root + 'base_scenarios.py', bytes: 10_833,
    sha256: '226bc95508de98b9abda46d209e8a7d6232b9afeae9c949021198916c4401f9d' },
  license: { path: 'LICENSE', bytes: 2_668,
    sha256: '2283d5566b38210fbfb9fcb06619f1d0a8101bff9df974ea8afc3393508e9015' },
}
export const snapshot = { path: 'scenarios.json', bytes: 2_965,
  sha256: '926e37c0305167e71632a49e481753b9f4d3b5f313b1a60df4141e1ed86a010b' }

interface Data {
  scenarios: { id: Id, name: string, request: string, tools: string[] }[]
  reminders: { reminder_id: string, content: string, created: number, due: number }[]
}

export function verify(file: typeof snapshot, data: Uint8Array) {
  if (data.length !== file.bytes || createHash('sha256').update(data).digest('hex') !== file.sha256) {
    throw new Error('ToolSandbox 文件校验失败 ' + file.path)
  }
}

function read(file: typeof snapshot) {
  const data = readFileSync(new URL(file.path, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  verify(file, Buffer.from(data))
  return data
}

export function load(): Data {
  read(sources.license)
  return JSON.parse(read(snapshot))
}
