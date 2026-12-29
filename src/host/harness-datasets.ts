export async function datasetPath(name: string) {
  const core = await import('../harness/parts/all.ts')
  return (Object.hasOwn(core, name) ? '../harness/parts/datasets/' : './part-datasets/') + name + '.ts'
}
