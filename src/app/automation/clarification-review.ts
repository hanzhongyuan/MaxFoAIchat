import { latestSupplement, type ProjectGroup, type SupplementCheck } from '../projects/index.ts'
import { managerIntent } from './manager-intent.ts'

export const questions = {
  report: '@群主 请确认具体是哪份报告？可以给出报告名称、编号或日期。',
  object: '@群主 你指的是哪一份材料？请给出名称或可识别的版本。',
  scope: '@群主 具体要处理哪一部分？请说明起止位置，例如章节或页码。',
  requirement: '@群主 这项工作具体需要怎样处理？请说明操作和预期结果。',
}

/** A correction without a reply link can flag a review, never change an existing request. */
export function correction(body: string) {
  return /(?:你|刚才|这里|之前|前面)[^。！？\n]{0,48}(?:[看搞弄记写]反了|[看搞弄记写]错了|理解(?:反了|错了|有误))|^(?:更正|纠正)(?:一下)?[，,：:]/u.test(body)
}

export function stopsQuestions(body: string) {
  return /^(?:请)?(?:(?:不用|无需|无须|别|不要|不必)(?:再)?(?:问|追问|催问)|(?:问题|这件事|这条)?已(?:经)?(?:解决|处理|关闭)|到此为止)(?:了)?[！!。\s]*$/u.test(body)
}

/** Do not ask a model to resolve a bare deictic reference or let it suppress that question. */
function missingObject(question: string, supplement: string): SupplementCheck['focus'] | undefined {
  const body = managerIntent(supplement).body.replace(/[\s。！!，,]/gu, '')
  if (!/^(?:(?:我)?(?:指的|说的|要的)?(?:就是|还是|是|就|用|按|选|处理|请用|就用))?(?:[那这该][一]?(?:份|个|篇|张|项|本)|它|原来那份|上面那份|之前那份|同上|照旧)(?:报告|材料|文件|文档|表格)?(?:啊|呀|吧|了)?$/u.test(body)) return
  return /报告/u.test(question + body) ? 'report' : 'object'
}

export function reviewItems(group: ProjectGroup) {
  return group.requests.flatMap(item => {
    const latest = latestSupplement(group, item)
    if (!latest || item.supplementChecks?.at(-1)?.through === latest.messageId) return []
    const question = item.part.text
    const supplements = item.supplements!.map(s => s.text)
    return [{ through: latest.messageId, revision: item.revision, question, supplements,
      missing: missingObject(question, latest.text) }]
  })
}
