import type { Builtin } from '../../src/host/harness-catalog.ts'
import type { MemoryContext } from '../../src/harness/memory/index.ts'

// 保留原有记录和检索规则，查找时忽略查询两端多余的空白。
export default (Base: Builtin<'MemoryManager'>) => class extends Base {
  override lookup(ctx: MemoryContext, query: string, limit = 10) {
    return super.lookup(ctx, query.trim(), limit)
  }
}
