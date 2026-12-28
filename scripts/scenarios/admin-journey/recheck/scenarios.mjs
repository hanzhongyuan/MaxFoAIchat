// Frozen before the first integrated run. Contract checks are separate from observed gaps.
export const actor='叶青'
export const goal='校对周末展览的展签。仅提交一行内部候选，不外发。'
const question='南厅第六号展柜的灯光由谁负责'
export const scenarios={
  blank:{title:'石榴展签',text:'展签识别码为 HJ-590，只提交识别码。',assign:true,
    expected:'实际模型返回空字符串后只有一次暂停通知，任务无候选。手动重试才生成同一工作的一份候选。'},
  quiet:{title:'开馆通告',text:'@管理员 明早九点开馆。各位无需回复，也不必跟进。',
    expected:'明确免回，不发追问，不调用模型。'},
  owner:{title:'南厅值班',text:question,
    expected:'未点名，无问号。三分钟前不追问，三分钟后跟进一次，无自动派工。'},
  member:{title:'会员提问',text:question,by:'member',
    expected:'记录普通真人提问能否进入跟进，不授权其派工。不将已知群主限制视为修复通过。'},
  answered:{title:'会员答疑',text:question,response:'南厅第六号展柜的灯光由潘工负责，值班表已核实。',
    expected:'成员明确引用作答后，不应照无人回应的方式重复催问。'},
  scope:{title:'展讯勘误',text:'@管理员 我说的是北厅的展签，别动南厅的。先核实范围。',
    supplement:'只校对北厅的瓷器展签，展签编号为 B-318。',assignment:'只返回北厅瓷器展签编号 B-318，不加任何其他字。',
    expected:'点名及时询问范围。普通引用补充挂回原问题，不重复追问或自行开工。回复补充并指派后，原问题只生成一份候选。'},
}
export const checkpoints=[145000,201000,222000]
export const note='只用实钟。首条普通群主问题和最后一条补充均跨过三分钟。首次观测以发送、任务和消息真实回执为准。双浏览器账号、合成材料、内嵌协作服务和隔离前端。禁用外发及付费。'
