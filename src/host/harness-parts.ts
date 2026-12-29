import { prepareHarnessParts, validateHarnessParts } from '../harness/parts/index.ts'

const selection = process.argv.indexOf('--selection')
prepareHarnessParts(new URL('./test-harness.ts', import.meta.url),
  selection < 0 ? undefined : process.argv[selection + 1])
export const parts = await import('./harness-catalog.ts')
validateHarnessParts()
