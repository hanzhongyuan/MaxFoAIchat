import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

export const revision = '092b196c1f8f14a54bbc62f24759d43bde46dd3b'
const cache = new URL('../../../.cache/evals/planning/', import.meta.url)
const command = 'node scripts/evals/planning/download.ts'

function source(task: 'logical_deduction' | 'tracking_shuffled_objects', size: 3 | 5 | 7,
  indices: number[], bytes: number, sha256: string) {
  const name = { 3: 'three_objects', 5: 'five_objects', 7: 'seven_objects' }[size]
  const path = `${task}/${name}/task.json`
  const directory = 'bigbench/benchmark_tasks'
  return {
    task, size, name, path, indices, bytes, sha256, cache: new URL(path, cache),
    api: `https://api.github.com/repos/google/BIG-bench/contents/${directory}/${path}?ref=${revision}`,
    raw: `https://raw.githubusercontent.com/google/BIG-bench/${revision}/${directory}/${path}`,
  }
}

// The upstream examples have no ID field. Keep the original zero-based indices.
export const sources = [
  source('tracking_shuffled_objects', 3, [76], 465_146,
    '74b74d3c8827c0387a3f24ee9efa7edd90b2d53af3daacb9961341af66f750a0'),
  source('logical_deduction', 3, [31], 120_606,
    '5e3f4a7569cb70bb1469374d3d34fb7883445a9d5743e1a81fd8dcdaf6fcb40f'),
  source('tracking_shuffled_objects', 5, [377, 628], 1_023_400,
    '6f747716801cb688d6b9a509f309a15c934b7afe611535830a004ceeb0cd6285'),
  source('logical_deduction', 5, [152, 253], 305_889,
    '552dec4d5067bdbe033e78e80fdf1f5a8061d17b385379b8ec5104fa17d07918'),
  source('tracking_shuffled_objects', 7, [1229, 1580], 1_818_680,
    '29126218e7354afda8f50ab2a44daaefdd63cc2bc23123c6b260b27dea3590a2'),
  source('logical_deduction', 7, [494, 635], 579_048,
    '5e24146d600b1b2e2d8958e23851e7c958b1a7644a2540fa0de7fa3e51a68cf7'),
]
export type Source = typeof sources[number]

export function verify(file: Source, data: Uint8Array) {
  if (data.length !== file.bytes || createHash('sha256').update(data).digest('hex') !== file.sha256) {
    throw new Error(`BIG-bench 校验失败 ${file.path}，请重新运行 ${command}`)
  }
}

export function readData(file: Source) {
  if (!existsSync(file.cache)) throw new Error(`BIG-bench 缺少 ${file.path}，请运行 ${command}`)
  const data = readFileSync(file.cache)
  verify(file, data)
  return JSON.parse(data.toString('utf8'))
}
