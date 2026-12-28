import { planningCase } from '../planning/index.ts'
import { readData, sources, type Source } from '../planning/source.ts'
import type { EvalCase } from '../types.ts'

// Freeze the held-out sample before any responses. The test reproduces selection
// from the public prompts without inspecting the values of target_scores.
const selected: Record<Source['task'], number[]> = {
  tracking_shuffled_objects: [260, 392, 727],
  logical_deduction: [129, 276, 304],
}

export function cases(): EvalCase[] {
  return sources.filter(file => file.size === 7).flatMap(file => {
    const data = readData(file)
    if (data.name !== file.name || data.preferred_score !== 'multiple_choice_grade') {
      throw new Error(`BIG-bench 题库格式无效 ${file.path}`)
    }
    return selected[file.task].map(index => {
      if (file.indices.includes(index) || !data.examples[index]) {
        throw new Error(`BIG-bench 留出样本重复或缺失 ${file.path}#examples[${index}]`)
      }
      return planningCase(file, index, data.task_prefix ?? '', data.examples[index])
    })
  })
}
