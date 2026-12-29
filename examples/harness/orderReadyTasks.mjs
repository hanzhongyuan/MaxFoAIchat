// 只改变已就绪任务的顺序。在同一组内保留原有的截止时间或发布顺序。
export default original => (rows, mode) => {
  const urgent = new Set(rows.filter(row => row.title.startsWith('【加急】')).map(row => row.id))
  return original(rows, mode).toSorted((a, b) => Number(urgent.has(b)) - Number(urgent.has(a)))
}
