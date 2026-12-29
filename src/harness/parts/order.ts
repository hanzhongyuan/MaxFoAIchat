/** Sorting can change the order, never the list of work or the retrieved records. */
export function inOrder<T extends { id: string }>(rows: T[], ids: readonly string[]): T[] {
  const byId = new Map(rows.map(row => [row.id, row]))
  if (!Array.isArray(ids) || rows.length !== ids.length) throw new Error('排序后条目数不符')
  return ids.map(id => {
    const row = byId.get(id)
    if (!row || !byId.delete(id)) throw new Error('排序结果包含未知或重复的编号')
    return row
  })
}
