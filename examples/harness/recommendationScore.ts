// 成功和失败样本等权，历史为空时保持未评分。
export function recommendationScore(successes: number, failures: number, offset = 2) {
  return successes + failures === 0 ? null : successes / (successes + failures + offset)
}
