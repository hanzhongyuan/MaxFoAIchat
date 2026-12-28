import assert from 'node:assert/strict'
import { modelBlocks, modelSpans } from '../../ui/components/model-message.ts'

// textContent concatenates neighbouring elements. Keep this projection local to
// display checks. The receipts and conversation history still compare raw text.
function projectedText(source) {
  const flatten = span => typeof span === 'string' ? span :
    span.kind === 'strong' ? span.content.map(flatten).join('') : span.text
  const inline = text => modelSpans(text).map(flatten).join('')
  return modelBlocks(source).map(block => {
    switch (block.kind) {
      case 'literal': return block.text
      case 'code': return block.language + block.text
      case 'list': return block.items.map(inline).join('')
      case 'table': return [block.header, ...block.rows].flat().map(inline).join('')
      default: return inline(block.text)
    }
  }).join('')
}

export async function checkReply(row, source) {
  const body = row.locator('.bubble > .model-message')
  await body.waitFor()
  assert.equal(await body.textContent(), projectedText(source))
}

export async function waitForPeerReply(page, source) {
  // A reply shown on the sending account can be an unformatted own message.
  const model = page.locator('.feed .bubble > .model-message').filter({hasText:projectedText(source)})
  const own = page.locator('.feed .bubble > p').filter({hasText:source})
  await model.or(own).first().waitFor({timeout:45_000})
}
