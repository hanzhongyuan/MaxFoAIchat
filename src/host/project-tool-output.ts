import { isDeepStrictEqual } from 'node:util'
import type { RuntimeContextOptions } from '../harness/context/index.ts'
import { toolRef, type ToolManager } from '../harness/tools/index.ts'
import { record } from './mcp-market/provider-kit.ts'
import { exaProviders, webReadingEvidence } from './mcp-market/provider-exa.ts'
import { productProviders, projectReadingNote } from './mcp-market/provider-products.ts'

const [{ offer: github }] = productProviders
const [{ offer: web }] = exaProviders

/** Only deduplicate the bundled adapter's own rendering of the exact structured data.
 * A manual service can use the same names, but its binding always starts with local. */
export function projectToolOutput(tools: Pick<ToolManager, 'selected' | 'inspect'>):
    NonNullable<RuntimeContextOptions['projectToolOutput']> {
  return (scope, result) => {
    const { output } = result
    if (result.status !== 'succeeded' || result.stopped || !record(output)) return
    const { source, structuredContent: data, content } = output
    if (!record(source)) return
    const offer = source.name === 'search_projects' ? github : source.name === 'web_search_exa' ? web : undefined
    if (!offer || source.service !== offer.serverName ||
        !record(data) || !record(data.evidence) || data.evidence.provider !== offer.id ||
        data.evidence.tool !== source.name || data.evidence.source !== offer.source || data.evidence.version !== offer.version ||
        !Array.isArray(content) || content.length !== 1 || !record(content[0]) ||
        content[0].type !== 'text' || typeof content[0].text !== 'string') return
    const ctx = { ...scope, taskId:scope.taskId ?? scope.workId }
    const tool = tools.selected(ctx).find(t => t.ref === result.ref)
    if (!tool || tool.effect !== 'read' || tool.bindingRef.startsWith('local.') || toolRef(tool) !== result.ref ||
        !isDeepStrictEqual(source, {service:tool.service, bindingRef:tool.bindingRef, name:tool.name, version:tool.version}) ||
        !isDeepStrictEqual(tools.inspect(ctx,result.id),result)) return
    if (offer === web) {
      const evidence = webReadingEvidence(data,content[0].text)
      if (evidence) return {...output, structuredContent:evidence}
      return
    }
    const note = projectReadingNote(data, content[0].text)
    if (note) return { ...output, content:[{ ...content[0], text:note }] }
  }
}
