import type { EvalCase } from '../types.ts'
import { readData, sources, type Source } from './source.ts'

interface Example {
  input: string
  target_scores: Record<string, number>
}

export function planningCase(file: Source, index: number, prefix: string, example: Example): EvalCase {
  const id = `${file.task}/${file.name}/task.json#examples[${index}]`
  const { input, target_scores: scores } = example
  // Label order depends only on the option text, never on upstream score order.
  const choices = Object.keys(scores).sort()
  if (!input.trim() || choices.length !== file.size || choices.some(key =>
    !key.trim() || ![0, 1].includes(scores[key])) || choices.filter(key => scores[key] === 1).length !== 1) {
    throw new Error(`BIG-bench 选项或评分无效 ${id}`)
  }
  const labels = 'ABCDEFG'.slice(0, file.size)
  const expected = labels[choices.findIndex(choice => scores[choice] === 1)]
  const task = file.task === 'tracking_shuffled_objects'
    ? 'Choose the option that completes the final sentence.'
    : 'Choose the one statement that must be true.'
  return {
    id,
    prompt: [
      task, prefix + input, '', ...choices.map((choice, i) => `${labels[i]}) ${choice}`), '',
      `Reply with exactly one letter (${labels.split('').join(', ')}). Do not include an explanation.`,
    ].join('\n'),
    score(answer) {
      const response = answer.trim()
      if (!/^[A-Ga-g]$/u.test(response) || !labels.includes(response.toUpperCase())) {
        return { passed: false, reason: 'invalid_answer_format' }
      }
      const passed = response.toUpperCase() === expected
      return { passed, reason: passed ? 'matched' : 'answer_mismatch' }
    },
  }
}

export function cases(): EvalCase[] {
  return sources.flatMap(file => {
    const data = readData(file)
    if (data.name !== file.name || data.preferred_score !== 'multiple_choice_grade') {
      throw new Error(`BIG-bench 题库格式无效 ${file.path}`)
    }
    return file.indices.map(index => planningCase(file, index, data.task_prefix ?? '', data.examples[index]))
  })
}
