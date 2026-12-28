/** The recommended catalog excludes internal research and review specialties. */
const specialized=new Set(['memory','knowledge','experience','audit','architecture','harness','product','verification','synthesis'])
export const isSpecialistTemplate=(id:string)=>specialized.has(id)
