import { avatarGroups, avatarKey, type AvatarGroup } from '../../src/shared/agent-avatars.ts'
import type { Agent } from '../../src/shared/api.ts'

type Design = [label:string, animal:string, accessory:string, palette:number, mood:string]
interface Series { name:string, role:string, designs:Design[] }

// The nine alternates for each new role form a fixed rotation. These pairs of
// animals and accessories are disjoint from both the original art and the leads.
// Keep the order and the numeric row on each role independent of template order.
const creatures = [
  ['rabbit','白兔'],['whale','蓝鲸'],['raccoon','浣熊'],['bird','小鸟'],['hamster','仓鼠'],['sheep','小羊'],
  ['leopard','雪豹'],['owl','猫头鹰'],['bear','棕熊'],['chipmunk','花栗鼠'],['panda','熊猫'],['hedgehog','刺猬'],
  ['axolotl','六角龙'],['calico','三花猫'],['bee','小蜂'],['corgi','柯基'],['dalmatian','斑点狗'],['fennec','耳廓狐'],
] as const
const outfits = [
  ['pilot','飞行','smile'],['scarf','围巾','wink'],['moon','月影','calm'],
  ['gear','机械','happy'],['sunflower','向阳','laugh'],['sailor','水手','smile'],
  ['ribbon','领结','blush'],['orbit','星环','happy'],['crown','皇冠','wink'],
] as const
function series(row:number,name:string,role:string,lead:Design):Series {
  const alternates=outfits.map(([accessory,title,mood],i):Design=>{
    const [animal,label]=creatures[(row+i*5)%creatures.length]
    return [title+label,animal,accessory,(lead[3]+i+1)%10,mood]
  })
  return {name,role,designs:[lead,...alternates]}
}

// Each slot is a stable illustration. Do not reorder existing slots on upgrades.
export const collection: Record<AvatarGroup, Series> = {
  research:series(0,'知微','信息调研',['寻证赤狐','fox','detective',7,'smile']),
  data:series(1,'明析','数据分析',['读数企鹅','penguin','glasses',3,'smile']),
  spreadsheet:series(2,'方格','表格助手',['方块河狸','beaver','blocks',5,'happy']),
  writing:series(3,'文澜','文稿写作',['执笔橘猫','cat','pencil',1,'smile']),
  editor:series(4,'清词','修改润色',['校稿白猫','white','check',6,'wink']),
  documents:series(5,'简宁','文档整理',['阅卷小象','elephant','monocle',4,'smile']),
  meeting:series(6,'纪言','会议纪要',['听写垂耳兔','lop','headset',0,'calm']),
  report:series(7,'叙明','工作汇报',['讲台小狮','lion','scholar',9,'smile']),
  slides:series(8,'映真','演示文稿',['绘图鹦鹉','parrot','beret',2,'happy']),
  translation:series(9,'语桥','翻译校对',['同传海豚','dolphin','headphones',8,'smile']),
  email:series(10,'鸿雁','邮件沟通',['送信小鸡','chick','post',4,'wink']),
  schedule:series(11,'时序','日程安排',['守时小鼠','mouse','compass',1,'smile']),
  tutor:series(12,'小竹','学习辅导',['讲课树熊','koala','scholar',0,'happy']),
  coding:series(13,'亦程','编程助手',['编程黑猫','tux','engineer',7,'smile']),
  creative:series(14,'星野','创意设计',['灵感小龙','dragon','bulb',6,'laugh']),
  social:series(15,'小麦','新媒体运营',['街拍柴犬','shiba','camera',2,'wink']),
  support:series(16,'安禾','客服答疑',['倾听小狗','puppy','headset',5,'smile']),
  sales:series(17,'承言','客户跟进',['领队水獭','otter','captain',8,'happy']),
  assistant: {name:'小满', role:'通用助手', designs:[
    ['暖阳橘猫','cat','sprout',0,'smile'],
    ['奶油小狗','puppy','bandana',2,'wink'],
    ['杏仁兔','rabbit','bow',1,'happy'],
    ['铃铛浣熊','raccoon','bell',3,'smile'],
    ['晴天海豹','seal','sunflower',5,'wink'],
    ['豆沙团子','hamster','chef',4,'laugh'],
    ['云朵小羊','sheep','flower',6,'blush'],
    ['星球小满','bot','orbit',8,'happy'],
    ['薄荷小蛙','frog','headphones',7,'laugh'],
    ['邮差柴犬','shiba','post',9,'smile'],
  ]},
  planning: {name:'知远', role:'任务规划', designs:[
    ['领航赤狐','fox','pilot',2,'smile'],
    ['山野小熊','bear','ranger',0,'wink'],
    ['星海鲸鱼','whale','captain',8,'calm'],
    ['向北企鹅','penguin','compass',7,'happy'],
    ['晴空白鸽','bird','goggles',3,'smile'],
    ['登峰雪豹','leopard','beanie',5,'calm'],
    ['晨风小鹿','deer','leaf',1,'smile'],
    ['时光猫头鹰','owl','monocle',4,'wink'],
    ['信标一号','bot','antenna',9,'smile'],
    ['航线黑猫','tux','sailor',6,'happy'],
  ]},
  memory: {name:'念安', role:'记忆整理', designs:[
    ['记事垂耳兔','lop','flower',4,'calm'],
    ['松果花栗鼠','chipmunk','leaf',5,'smile'],
    ['暖笺小象','elephant','post',1,'happy'],
    ['枕月白猫','white','moon',6,'calm'],
    ['珍藏树熊','koala','ribbon',0,'wink'],
    ['胶卷熊猫','panda','goggles',8,'smile'],
    ['绒球小熊','bear','beanie',3,'blush'],
    ['书签小獭','otter','glasses',7,'smile'],
    ['年轮刺猬','hedgehog','sprout',9,'happy'],
    ['回声精灵','axolotl','bell',2,'laugh'],
  ]},
  knowledge: {name:'知夏', role:'知识提炼', designs:[
    ['博学猫头鹰','owl','scholar',5,'smile'],
    ['诗页白兔','rabbit','glasses',0,'wink'],
    ['书香三花','calico','pencil',8,'smile'],
    ['绿荫小鹦','parrot','leaf',1,'laugh'],
    ['好问熊猫','panda','scholar',3,'happy'],
    ['琥珀仓鼠','hamster','monocle',7,'smile'],
    ['灵光小蜂','bee','bulb',6,'wink'],
    ['墨水企鹅','penguin','beret',4,'calm'],
    ['墨镜树熊','koala','specs',9,'smile'],
    ['种子小龙','dragon','sprout',2,'blush'],
  ]},
  experience: {name:'启明', role:'经验复盘', designs:[
    ['启明星熊','bear','star',8,'smile'],
    ['回望飞狐','fox','scarf',1,'wink'],
    ['晨光小鸡','chick','sunflower',7,'happy'],
    ['复盘水獭','otter','pilot',3,'calm'],
    ['手账柴犬','shiba','pencil',0,'happy'],
    ['直觉神鹿','deer','moon',2,'calm'],
    ['拾光海豹','seal','camera',6,'laugh'],
    ['日晷花栗鼠','chipmunk','compass',4,'smile'],
    ['老友柯基','corgi','glasses',9,'wink'],
    ['闪念小满','bot','bulb',5,'smile'],
  ]},
  audit: {name:'小禾', role:'任务审查', designs:[
    ['侦探浣熊','raccoon','detective',1,'smile'],
    ['校对雪兔','rabbit','pencil',5,'calm'],
    ['细察花豹','leopard','monocle',7,'smile'],
    ['探照树蛙','frog','lamp',9,'wink'],
    ['打勾小狗','puppy','check',0,'happy'],
    ['检视黑猫','tux','glasses',4,'calm'],
    ['放哨小獭','otter','ranger',8,'wink'],
    ['洞察鸮','owl','specs',6,'smile'],
    ['清单小熊','panda','check',2,'happy'],
    ['麦穗刺猬','hedgehog','leaf',3,'smile'],
  ]},
  architecture: {name:'明远', role:'源码架构与微内核审查', designs:[
    ['筑巢河狸','beaver','hardhat',9,'smile'],
    ['蓝图小象','elephant','pencil',3,'calm'],
    ['桥梁棕熊','bear','goggles',1,'smile'],
    ['测绘斑点狗','dalmatian','ranger',4,'wink'],
    ['积木机器人','bot','blocks',0,'smile'],
    ['齿轮赤狐','fox','gear',5,'happy'],
    ['工坊熊猫','panda','hardhat',7,'calm'],
    ['木匠松鼠','chipmunk','bandana',8,'wink'],
    ['方舟鲸鱼','whale','engineer',2,'smile'],
    ['机芯小龙','dragon','goggles',6,'laugh'],
  ]},
  harness: {name:'芷宁', role:'AI Harness 审查', designs:[
    ['脉冲机灵','bot','headphones',6,'smile'],
    ['星环小龙','dragon','orbit',9,'wink'],
    ['路由耳廓狐','fennec','antenna',3,'calm'],
    ['雷达白猫','white','headset',7,'smile'],
    ['接力小蜂','bee','goggles',0,'happy'],
    ['信号六角龙','axolotl','antenna',5,'smile'],
    ['连线树熊','koala','headset',2,'calm'],
    ['转轴河狸','beaver','gear',8,'happy'],
    ['星链企鹅','penguin','orbit',1,'wink'],
    ['节拍小狗','corgi','headphones',4,'smile'],
  ]},
  product: {name:'言初', role:'客户端与服务端审查', designs:[
    ['交互柯基','corgi','headset',3,'smile'],
    ['画板三花','calico','beret',5,'wink'],
    ['界面海豚','dolphin','glasses',0,'happy'],
    ['像素小熊','bear','blocks',6,'smile'],
    ['云端小鸟','bird','post',9,'wink'],
    ['前端小狐','fennec','bow',4,'blush'],
    ['桥接青蛙','frog','engineer',8,'smile'],
    ['传讯鹦鹉','parrot','headset',7,'laugh'],
    ['界面白猫','white','ribbon',2,'smile'],
    ['光标海豹','seal','star',1,'happy'],
  ]},
  verification: {name:'晓真', role:'测试质量与事实复核', designs:[
    ['求证熊猫','panda','detective',7,'smile'],
    ['显微镜小鼠','mouse','specs',8,'calm'],
    ['回归斑点狗','dalmatian','check',3,'wink'],
    ['准星雪豹','leopard','goggles',0,'smile'],
    ['标尺河狸','beaver','pencil',6,'calm'],
    ['实验小鸡','chick','glasses',2,'happy'],
    ['真相耳廓狐','fennec','monocle',4,'wink'],
    ['巡查刺猬','hedgehog','lamp',5,'smile'],
    ['试跑垂耳兔','lop','bandana',9,'laugh'],
    ['比对三花','calico','check',1,'smile'],
  ]},
  synthesis: {name:'清和', role:'审查汇总与修订建议', designs:[
    ['和声小鹿','deer','ribbon',1,'smile'],
    ['归档小象','elephant','glasses',6,'calm'],
    ['拼图花猫','calico','blocks',0,'wink'],
    ['锦簇小羊','sheep','beret',3,'smile'],
    ['纽带蓝鲸','whale','bow',5,'happy'],
    ['摘要鹦鹉','parrot','pencil',8,'smile'],
    ['聚光小鼠','mouse','star',2,'laugh'],
    ['收束黑猫','tux','post',4,'calm'],
    ['圆融海豚','dolphin','sailor',9,'wink'],
    ['合奏雪兔','rabbit','headphones',7,'smile'],
  ]},
  manager: {name:'AI 管理员', role:'群内协调与进度跟踪', designs:[
    ['值班队长','bot','captain',5,'smile'],
    ['雪山指挥豹','leopard','headset',2,'calm'],
    ['群星小狮','lion','crown',9,'smile'],
    ['派工柴犬','shiba','captain',6,'wink'],
    ['协调企鹅','penguin','headset',3,'happy'],
    ['森林领队鹿','deer','star',0,'smile'],
    ['联络信使鸟','bird','captain',8,'calm'],
    ['护航小龙','dragon','crown',4,'wink'],
    ['带班浣熊','raccoon','headset',1,'smile'],
    ['守望小狮','lion','ranger',7,'happy'],
  ]},
}
export const items = avatarGroups.flatMap(group => collection[group].designs.map(([label,animal,accessory,palette,mood],index) =>
  ({id: avatarKey(group,index),group,label,animal,accessory,palette,mood})))
export type Portrait = typeof items[number]
export const portraits = new Map(items.map(item => [item.id,item]))

export function groupFor(agent: Agent): AvatarGroup {
  if (agent.manager) return 'manager'
  const match = avatarGroups.find(key => key !== 'manager' && key === agent.templateId)
  return match ?? avatarGroups.find(key => key !== 'manager' && collection[key].role === agent.role) ?? 'assistant'
}
export function defaultPortrait(agent: Agent) {
  const group = groupFor(agent)
  if (agent.manager || agent.name === collection[group].name) return avatarKey(group,0)
  let hash = 0
  for (const ch of agent.id) hash = (31 * hash + ch.charCodeAt(0)) >>> 0
  return avatarKey(group,hash % collection[group].designs.length)
}
