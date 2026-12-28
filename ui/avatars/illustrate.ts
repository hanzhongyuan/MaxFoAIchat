import { portraits, type Portrait } from './catalog.ts'

// All geometry is local artwork. Only enumerated library IDs enter the SVG renderer.
const ink='#202840', cream='#FFF4D9', snow='#FFFCF4', rose='#FF9A89', gold='#FFD45F'
const sky='#6ACEF5', mint='#60D8B6', plum='#7854B5', dark='#40455C'
const palettes = [
// field, light, jacket, accent
  ['#7AD8BF','#CAFAE6','#158678','#FFD862'], ['#FFA280','#FFE0BE','#A83F53','#F9C659'],
  ['#72AFF1','#C9EBFF','#3354A0','#FF9F61'], ['#FFC24B','#FFF2AE','#287B85','#FF8252'],
  ['#F29CC3','#FFE3E3','#A94170','#FFF198'], ['#69CAE4','#D3FAED','#11586F','#FFD851'],
  ['#AA99EA','#E8DEFF','#5F429A','#FFBC7B'], ['#AAD269','#F0F8AF','#305E49','#FF9849'],
  ['#6275C9','#B5CEFF','#292F6A','#65E2DD'], ['#F68B62','#FFDCA5','#273F64','#62E1BB'],
]
const path = (d:string, fill=ink) => '<path d="'+d+'" fill="'+fill+'"/>'
const oval = (x:number,y:number,rx:number,ry:number,fill:string) =>
  '<ellipse cx="'+x+'" cy="'+y+'" rx="'+rx+'" ry="'+ry+'" fill="'+fill+'"/>'
const dot = (x:number,y:number,r:number,fill:string) => oval(x,y,r,r,fill)
const box = (x:number,y:number,w:number,h:number,r:number,fill:string) =>
  '<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+h+'" rx="'+r+'" fill="'+fill+'"/>'
const line = (d:string,w=3,color=ink) =>
  '<path d="'+d+'" fill="none" stroke="'+color+'" stroke-width="'+w+'"/>'
const group = (transform:string,body:string) => '<g transform="'+transform+'">'+body+'</g>'
const both = (body:string) => body + group('translate(128 0) scale(-1 1)',body)
const edge = (body:string,w=3,color=ink) => '<g stroke="'+color+'" stroke-width="'+w+'">'+body+'</g>'
const star = (x:number,y:number,r:number,c=gold) =>
  group('translate('+x+' '+y+') scale('+r/10+')',path('M0-10Q1-1 10 0Q1 1 0 10Q-1 1-10 0Q-1-1 0-10',c))
const stamp = (x:number,y:number,r:number) => group('translate('+x+' '+y+') scale('+r/10+')',
  edge(path('M0-11L3-4 11-3 5 2 7 10 0 6-7 10-5 2-11-3-3-4Z',gold),2.5))
const leaf = (d:string,light=false) => edge(path(d,light?'#A5DE6A':'#39B583'),2.6)

const coat: Record<string,string> = {
  cat:'#FFAC4B', puppy:'#F0AD6C', rabbit:snow, raccoon:'#9198AC', seal:'#E8F4FF', hamster:'#FFC06F',
  sheep:cream, bot:snow, frog:'#8BE096', shiba:'#E99349', fox:'#FF8646', bear:'#C48760',
  whale:'#5FA7E2', penguin:'#354065', bird:'#E9F5FF', leopard:'#E6DDCE', deer:'#D69053', owl:'#C77A48',
  tux:'#3B4051',lop:'#FFF4E3',chipmunk:'#D98D49',elephant:'#99B8D2',white:snow,koala:'#A7B2BD',
  panda:snow,otter:'#AE714D',hedgehog:'#FFE0AF',axolotl:'#FFBCC9',calico:snow,parrot:'#67CFAD',
  bee:gold,dragon:'#6DCDB3',chick:gold,corgi:'#F4A344',beaver:'#B47950',dalmatian:snow,
  fennec:'#FFD393',dolphin:'#80CEDF',mouse:'#C2BCD0',lion:'#FBC263',
}
function faceShape(a:string, fur:string) {
  const round = (rx:number,ry:number) => oval(64,72,rx,ry,fur)
  if(a==='bot') return box(18,36,92,74,27,fur)
  if(a==='whale'||a==='dolphin') return round(48,39)
  if(a==='rabbit'||a==='lop'||a==='chick'||a==='penguin'||a==='mouse') return round(40,40)
  if(a==='frog') return path('M18 78Q18 68 25 61C15 25 49 20 61 41H67C79 20 113 25 103 61Q110 68 110 78C110 119 18 119 18 78Z',fur)
  if(a==='fox'||a==='fennec'||a==='shiba'||a==='raccoon')
    return path('M21 68C24 20 104 20 107 68L114 78Q109 91 91 98Q76 107 64 110Q52 107 37 98Q19 91 14 78Z',fur)
  if(a==='owl') return path('M23 63Q18 51 20 30L42 39Q64 32 86 39L108 30Q110 51 105 63C126 129 2 129 23 63Z',fur)
  if(a==='sheep') return path('M29 57Q13 37 41 34Q43 18 60 28Q79 15 89 35Q112 34 103 57Q121 66 105 85Q111 103 89 102Q80 117 64 108Q46 119 38 104Q15 109 21 85Q5 69 29 57Z',fur)
  return path('M21 70C21 20 107 20 107 70C119 126 9 126 21 70Z',fur)
}
function silhouette(a:string, fur:string, accent:string) {
  const pair = (d:string, inside:string, c=fur, inner=rose) => both(edge(path(d,c),3.6)+path(inside,inner))
  const ears = (x:number,y:number,r:number,c=fur,inner=rose) => both(edge(dot(x,y,r,c),3.5)+dot(x,y,r*.57,inner))
  switch(a) {
    case 'fox': case 'cat': case 'white': case 'calico': case 'tux': case 'corgi': case 'shiba':
    case 'fennec': case 'leopard': {
      const tall=['fennec','corgi','fox'].includes(a)
      const ear=edge(path(tall?'M24 69Q7 41 14 11Q32 10 53 46Z':'M24 67Q16 38 24 21Q40 24 52 46Z',a==='calico'?dark:fur),3.6)
      const inside=path(tall?'M26 55Q19 39 20 23L41 44Z':'M29 53Q25 41 29 31L43 46Z',a==='fox'?cream:rose)
      return ear+inside+group('translate(128 0) scale(-1 1)',ear.replace(dark,'#FFA34A')+inside)
    }
    case 'rabbit': return pair('M32 57C-2 3 50-16 54 53Z','M34 42C13-5 45 4 45 42Z')
    case 'lop': return pair('M47 40C2 23-5 109 20 105Q31 103 37 67Z','M25 49Q10 70 15 94Q20 96 26 66Z','#D59974','#FFBFAC')
    case 'puppy':case 'dalmatian':return pair('M50 39C21 12 1 54 10 78Q24 90 34 67Z','M33 38Q19 41 16 60Q23 48 34 46Z',a==='puppy'?'#955838':dark,a==='puppy'?'#CA804E':'#697085')
    case 'panda':return ears(29,41,18,ink,dark)
    case 'mouse':return ears(27,41,22)
    case 'hamster':return ears(31,44,16)
    case 'bear':case 'beaver':return ears(32,40,15,fur,'#774335')
    case 'koala':return ears(22,49,19,fur,snow)
    case 'otter':return ears(24,55,11,fur,'#89513A')
    case 'chipmunk':case 'raccoon':return pair('M20 62Q10 14 49 40Z','M26 52Q16 25 41 43Z',fur,dark)
    case 'elephant': return ears(26,64,23,fur,'#EA9F9F')
    case 'sheep': return both(edge(oval(23,72,18,12,'#B38667'))+oval(18,73,8,5,rose))
    case 'deer': return both(line('M45 45Q30 33 34 15M37 31Q24 31 22 22',9,'#674032')+line('M45 45Q30 33 34 15M37 31Q24 31 22 22',3,'#BF7642'))+
      pair('M31 66Q8 58 8 38Q31 36 44 54Z','M29 57Q15 53 14 44Q27 45 35 54Z')
    case 'hedgehog':case 'lion': {
      const n=a==='lion'?11:16
      return Array.from({length:n},(_,i)=>group('rotate('+360*i/n+' 64 67)',edge(path(a==='lion'?
        'M46 45C26 9 83 4 82 37L80 58H48Z':'M47 47L58 12L76 36L72 60Z',a==='lion'?'#D86330':'#945641'),3))).join('')+dot(64,65,47,a==='lion'?'#D86330':'#945641')
    }
    case 'axolotl': return both(edge(path('M27 88Q0 99 7 78L16 73Q-7 51 13 53Q3 23 25 44L37 60Z','#F7758D')))
    case 'dragon':return pair('M28 60Q12 37 29 16Q29 32 48 43Z','M25 43L28 29L32 45Z',gold,cream)+
      both(edge(path('M29 78L6 60L9 82L24 88Z',mint)))
    case 'bee':return both(line('M45 41Q43 22 26 24',4)+dot(26,23,6,ink)+dot(24,21,2,cream)+edge(oval(16,87,12,19,'#D7FCFF')))
    case 'bot':return both(edge(box(11,58,15,26,7,accent),3.5))
    case 'whale':case 'dolphin': return edge(path(a==='whale'?'M47 43Q35 27 25 34Q18 21 29 20Q43 20 50 36Q54 12 63 22Q66 27 54 40Z':'M47 42Q40 25 55 17Q55 32 73 37Z',a==='whale'?sky:fur))
    case 'bird':case 'chick':case 'parrot':return edge(path('M49 46Q26 21 56 31Q54 8 69 28Q91 14 72 44Z',a==='parrot'?rose:fur))
    default:return ''
  }
}
function markings(a:string,coat:string,accent:string) {
  const creamCheeks=path('M23 75Q42 98 64 70Q88 97 105 74C105 118 23 118 23 75',cream)
  const inner=oval(64,86,27,18,cream)
  const blaze=path('M52 34Q65 31 76 34C66 56 75 68 83 77H45Q62 50 52 34Z',snow)
  const tabs=both(line('M24 68L34 71M23 79L31 78',4,'#AD5334'))
  switch(a){
    case 'cat':return tabs+path('M44 38L51 48L54 35L63 54L71 34L75 47L83 38Q64 29 44 38','#C56B29')+inner
    case 'white':return both(line('M27 72L34 74M28 81L36 80',3,'#BC9C8A'))+path('M57 35Q74 29 87 42C79 57 61 49 57 35','#E6C1A5')
    case 'tux':return path('M24 78Q48 81 64 51Q80 81 104 78C105 117 22 117 24 78',snow)
    case 'calico':return path('M24 62Q27 36 61 34C54 66 43 68 24 62',dark)+path('M71 35Q103 39 104 67Q76 65 71 35','#F5A047')+both(line('M24 79H31M26 85L32 83',2))
    case 'puppy':case 'corgi':return blaze+creamCheeks+both(dot(43,57,4,cream))
    case 'dalmatian':return oval(45,63,15,19,dark)+dot(85,48,7,dark)+dot(97,59,4,dark)+dot(94,89,6,dark)
    case 'fox':case 'fennec': return path('M18 78Q41 68 64 84Q88 68 110 78Q100 96 64 108Q28 95 18 78',cream)+both(line('M43 55L51 58',4,'#B35826'))
    case 'shiba':return both(oval(45,55,6,4,cream))+creamCheeks
    case 'raccoon':return both(path('M19 77Q35 47 58 68Q55 90 19 77',dark))+inner
    case 'chipmunk':return both(path('M35 45Q42 38 53 36L56 64Z','#935035'))+path('M55 35H72L64 62Z',cream)+creamCheeks
    case 'panda':return both(group('rotate(27 45 68)',oval(45,68,13,17,dark)))
    case 'otter':case 'bear':case 'beaver':return inner+both(dot(46,85,1.6,'#A96642')+dot(41,81,1.5,'#A96642'))
    case 'hamster':return creamCheeks+both(oval(35,82,11,10,'#FFAF77'))
    case 'deer':return inner+both(dot(42,49,3.5,cream)+dot(51,43,3,cream)+dot(34,57,2,cream))
    case 'owl':return both(oval(46,68,22,24,cream))+both(line('M29 49Q46 46 60 59',4,'#8A4937'))
    case 'penguin':return both(oval(49,76,21,23,snow))+oval(64,91,28,15,snow)
    case 'parrot':return both(oval(47,71,16,18,cream))+path('M49 38Q68 29 82 41L64 60Z',sky)
    case 'bird':return path('M26 62Q35 24 81 37Q101 46 102 64L66 53Z',sky)
    case 'sheep':return oval(64,75,34,29,'#E9B981')+dot(47,47,12,cream)+dot(63,48,11,cream)+dot(81,44,14,cream)
    case 'hedgehog':return both(path('M28 61Q36 37 64 43L64 66Q47 47 28 61','#BB7147'))+inner
    case 'koala':return oval(64,80,9,11,ink)+oval(61,75,3,1.6,'#7D8AA6')
    case 'bot':return box(26,49,76,44,19,'#182E4B')+box(55,99,18,4,2,coat)+dot(92,44,2,accent)
    case 'frog':return both(dot(43,51,13,cream))+oval(64,89,32,16,'#D8F7B2')
    case 'bee':return both(path('M34 46Q42 37 52 36L48 56Z',dark))+both(line('M25 74L30 82',5,dark))
    case 'leopard':return both(dot(33,55,4,'#68554C')+dot(45,44,5,'#68554C')+dot(57,40,3,'#68554C')+dot(27,72,3,'#68554C'))+inner
    case 'whale':case 'dolphin':return path('M20 83Q56 105 107 79Q98 108 64 108Q29 108 20 83Z','#D6F5FB')
    case 'dragon':return path('M49 36L63 24L76 36L64 47Z','#249381')+oval(64,86,25,15,'#CCF1C7')+both(oval(58,80,2,2.8,ink))
    case 'elephant':return both(line('M29 71L34 69M29 79L33 77',2.5,'#6285AB'))
    case 'lion':return inner+both(path('M43 38L52 47L54 35Z','#CB622E'))
    default:return ''
  }
}
function expression(a:string,mood:string,fur:string) {
  const robot=a==='bot', frog=a==='frog'
  const cy=frog?51:robot?71:68
  const gap=a==='owl'||frog?20:robot?17:18
  const eyes=[-1,1].map(side=>{
    const x=64+gap*side
    const invert=['raccoon','panda','tux','bot'].includes(a) || (a==='dalmatian' && side<0)
    const color=robot?mint:invert?snow:ink
    if(mood==='happy' || mood==='laugh'||(mood==='wink'&&side>0))
      return line('M'+(x-5)+' '+(cy+2)+'q5-9 10 0',4,color)
    if(mood==='calm')return line('M'+(x-5)+' '+cy+'q5 6 10 0',3.4,color)
    if(robot)return box(x-4,cy-8,8,16,4,mint)
    const r=a==='owl'?8:5.4
    return oval(x,cy,r,r+1.7,color)+dot(x-1.3,cy-2.1,1.9,invert?ink:snow)
  }).join('')
  const cheeks=both(oval(35,81,mood==='blush'?9:6.3,3.5,robot?'#F58FA6':rose))
  const grin=path('M56 85Q64 88 72 85C71 100 57 100 56 85Z')+path('M59 92Q64 89 69 92Q64 99 59 92',rose)
  const cute=mood==='laugh'?grin:line('M55 86Q59 91 64 85Q69 91 73 86',2.5)
  const smile=mood==='laugh'?grin:line('M56 84Q64 93 72 84',3)
  let mouth=''
  switch(a){
    case 'elephant':mouth=edge(path('M55 81Q56 111 77 98Q83 95 76 87Q67 92 69 80',fur),2.6)+line('M56 87L62 86M58 92L64 91',2,'#6384A4');break
    case 'parrot':case 'chick':case 'owl':case 'bird':case 'penguin':
      mouth=edge(path('M54 80Q64 70 74 80Q65 96 54 80Z','#FF9B40'),2.7)+line('M57 81H71',1.8);break
    case 'koala':mouth=line('M58 94Q64 98 70 94',2.4);break
    case 'bot':mouth=line('M58 79Q64 85 70 79',2.7,snow);break
    case 'axolotl':case 'dragon':case 'whale':case 'dolphin':case 'bee':case 'frog':mouth=smile;break
    case 'beaver':mouth=edge(box(58,86,12,10,2,snow),2.2)+line('M64 88V95',1.6)+cute+oval(64,79,8,5,ink);break
    case 'seal':case 'otter':case 'cat':case 'tux':case 'white':case 'calico':case 'lion':case 'leopard':
      mouth=both(line('M43 87L31 91M46 91L38 97',2.2))+cute+path('M58 78Q64 75 70 78Q64 89 58 78');break
    default:mouth=cute+oval(64,79,a==='mouse'?5:6.3,4.1,a==='mouse'?'#B73C51':ink)
  }
  return cheeks+eyes+mouth
}
function accessory(kind:string,jacket:string,accent:string,animal:string) {
  const badge=edge(dot(90,44,11,jacket),2.7)
  const glasses = (y:number,square=false) => both(edge(square?box(32,y-11,27,22,6,'none'):dot(46,y,13,'none'),3.5)
    +line('M28 '+(y-3)+'h5',3))+line('M59 '+(y-2)+'h10',3.4)
  const flower=(c:string)=>group('translate(92 40) rotate(12)',
    edge(Array.from({length:5},(_,i)=>group('rotate('+i*72+')',oval(0,-9,6,7,c))).join(''),1.7)
    +dot(0,0,6,gold)+dot(-2,-2,2,cream))
  const bow = group('translate(88 39) rotate(22)',edge(path('M0 0Q-20-23-16 3Q-15 19 0 4Q18 18 17-3Q16-18 0 0Z','#F15D72'))+edge(dot(0,2,5,gold),2))
  const medal = edge(dot(64,111,11,gold))+dot(64,111,7,accent)
  const strap = edge(path('M34 100Q64 114 94 100L96 110Q64 124 32 110Z',jacket),2.6)
  const brim = edge(path('M25 47Q64 38 103 47Q91 56 64 55T25 47Z',jacket))
  const cap = edge(path('M29 43Q33 14 64 15Q95 14 99 43Z',jacket))
  const band = edge(path('M28 41Q64 33 100 41L100 49Q64 43 28 49Z',accent),2.5)
  const speaker=both(edge(box(11,56,16,28,7,jacket))+box(14,62,5,15,2,accent))
  const arc=line('M16 70C12 5 116 5 112 70',7)+line('M16 70C12 5 116 5 112 70',3,jacket)
  switch(kind){
    case 'sprout':return line('M64 39Q61 26 71 22',4)+leaf('M65 29Q65 8 91 12Q86 34 65 29Z',true)+leaf('M62 32Q39 35 38 15Q60 12 62 32Z')
    case 'leaf':return group('rotate(-12 86 40)',leaf('M70 46Q73 20 107 24Q102 55 70 46Z',true)+line('M70 46L94 32',2.6,'#285E49'))
    case 'sunflower':return flower('#FFAB36')
    case 'flower':return flower('#FF8DA2')
    case 'bow':return bow
    case 'ribbon':return group('translate(64 111)',edge(path('M0 0Q-25-22-19 3Q-18 18 0 5Q20 18 19-3Q17-17 0 0Z','#E85567'))+edge(dot(0,2,5,gold),2))
    case 'bell':return strap+medal+line('M57 109L71 109M64 114V120',2.4)+dot(64,114,2.7,ink)
    case 'compass':return strap+medal+dot(64,111,8,snow)+path('M68 104L61 110L67 113Z','#E85249')+path('M60 118L61 110L67 113Z',jacket)
    case 'camera':return strap+edge(box(48,103,32,20,5,dark))+edge(dot(64,113,7,sky),2)+dot(62,110,2,snow)+dot(75,108,2,rose)
    case 'bandana':return edge(path('M28 97Q64 113 100 97Q100 112 65 125Q34 114 28 97Z','#ED5852'))+line('M49 111L65 118L80 111',2.5,cream)
    case 'scarf':return edge(path('M80 106L108 112L99 125L77 111Z',rose))+edge(box(30,99,68,15,7,rose))+line('M43 101L40 111M53 101L50 111',4,cream)
    case 'moon':return edge(path('M96 25C76 20 65 54 95 54Q109 53 111 41C96 47 87 35 96 25Z',gold),2.5)+star(102,31,6,cream)
    case 'star':return stamp(91,39,15)
    case 'post':return cap+brim+edge(box(51,23,26,16,3,cream),2.3)+line('M52 25L64 33L76 25',2.4,'#D65F4B')
    case 'check':return badge+line('M84 44L89 49L96 39',3.6,snow)
    case 'pencil':return group('translate(8 -7) rotate(22 96 47)',edge(box(91,23,10,39,2,gold),2.6)+box(92,26,8,7,1,rose)+line('M91 34H101',2.6)+edge(path('M91 62L96 71L101 62Z',cream),2))
    case 'gear':return group('translate(92 39)',Array.from({length:8},(_,i)=>group('rotate('+i*45+')',box(-3,-15,6,8,1.2,ink))).join('')+edge(dot(0,0,10,gold))+dot(0,0,5,jacket))
    case 'orbit':return group('rotate(-13 64 27)',edge(oval(64,26,39,9,'none'),6)+edge(oval(64,26,39,9,'none'),3,gold)+edge(dot(94,20,7,rose),2.5))
    case 'bulb':return edge(path('M59 34C60 29 52 28 52 20C52 3 76 3 76 20C76 28 68 29 69 34Z',gold),2.6)+box(57,31,14,7,3,ink)+dot(60,17,3,snow)+line('M45 15L41 12M83 15L87 12',3)
    case 'antenna':return line('M55 38L44 19M73 38L84 19',4)+edge(dot(44,19,6,gold)+dot(84,19,6,rose),2.6)
    case 'monocle':return edge(dot(81,68,15,'none'),4.5)+edge(dot(81,68,15,'none'),2,gold)+line('M93 78Q104 85 96 100',2.4)+dot(96,100,3,gold)
    case 'glasses':case 'specs':return glasses(animal==='frog'?51:68,kind==='specs')
    case 'headset':return arc+speaker+line('M112 74Q111 94 84 95',4)+box(76,90,14,8,4,ink)
    case 'headphones':return arc+speaker
    case 'chef':return edge(path('M39 44L36 34C12 26 34 7 48 16C49 1 79 1 80 16C101 4 111 34 93 35L91 44Z',snow))+line('M42 37H85M51 35L49 29M75 35L78 28',2.5,'#ACB5C2')
    case 'ranger':return edge(path('M33 43L42 18Q49 13 64 19Q79 13 86 18L95 43Z','#C29452'))+band+brim
    case 'pilot':case 'goggles':return (kind==='pilot'?cap:'')+line('M28 43H100',9,'#653F3D')+both(edge(box(36,31,25,20,8,cream))+box(39,34,19,14,6,sky)+line('M42 44L48 37',2.6,snow))
    case 'captain':return edge(path('M32 42L23 28Q64-1 105 28L96 42Z',snow))+band+brim+stamp(64,29,10)
    case 'sailor':return edge(path('M35 45Q29 37 25 22Q64 29 103 22L93 45Z',snow))+band+line('M37 34H91',3,jacket)
    case 'beanie':return cap+edge(dot(64,14,10,accent))+edge(box(25,36,78,15,6,jacket))+line('M37 40V47M47 40V47M57 40V47M67 40V47',2.4,accent)+box(78,39,13,9,2,cream)
    case 'scholar':return line('M99 25V50',3)+box(96,46,7,11,3,gold)+edge(box(36,24,56,19,4,jacket))+edge(path('M18 24L64 7L110 24L64 37Z',dark))+line('M64 21L95 27',2,gold)
    case 'beret':return group('rotate(-10 64 32)',line('M66 20L67 12',6)+edge(path('M31 44Q14 29 41 21C72 11 112 27 94 43Z',jacket))+edge(box(32,39,61,7,3,accent),2.7))
    case 'detective':return cap+line('M52 20L50 39M72 19L78 39M39 29L88 29',4,accent)+brim+edge(dot(64,15,5,jacket))
    case 'lamp':return group(animal==='frog'?'translate(0 -10)':'',cap+band)+edge(dot(64,37,12,ink))+dot(64,37,8,gold)+dot(61,34,4,cream)
    case 'hardhat':return edge(path('M30 42Q32 15 64 15T98 42Z',gold))+edge(box(56,12,16,30,5,'#FFAD3D'),2.7)+edge(box(23,38,82,10,5,gold))
    case 'blocks':return edge(box(42,25,22,15,3,sky)+box(64,25,22,15,3,rose)+box(53,10,22,15,3,gold),2.5)
    case 'engineer':return group(animal==='frog'?'translate(0 -11)':'',cap+band+edge(path('M64 41L100 38Q124 45 99 50L70 49Z',jacket))+dot(50,31,5,cream))
    case 'crown':return edge(path('M39 42L33 17L53 28L64 9L77 28L95 17L88 42Z',gold))+edge(box(39,37,50,9,4,'#FFAD4E'),2.4)+edge(dot(64,32,5,rose),2)
    default:throw new Error('Unknown avatar accessory: '+kind)
  }
}
export function illustration(item:Portrait) {
  const {animal:a,accessory:kind,palette,mood} = item
  const [field,light,jacket,accent] = palettes[palette]
  const fur = coat[a]
  if(!fur)throw new Error('Unknown avatar character: '+a)
  const base = '<defs><linearGradient id="field" x2=".18" y2="1"><stop stop-color="'+light+'"/><stop offset="1" stop-color="'+field+'"/></linearGradient></defs>'
    +box(0,0,128,128,0,'url(#field)')+dot(64,83,57,'#FFFFFF38')
    +star(15,30,7,snow)+star(113,94,7,snow)+dot(107,17,3,'#FFFFFFB0')+dot(16,101,3,'#FFFFFFB0')
  const body=edge(path('M20 134Q23 96 64 96Q105 96 108 134Z',jacket),3.8)
    +path('M48 108L64 129L80 108Z',cream)+line('M38 126L42 120M90 126L86 120',3,accent)
  const head=silhouette(a,fur,accent)+edge(faceShape(a,fur),3.6)+markings(a,jacket,accent)+expression(a,mood,fur)
  return '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 128 128" stroke-linecap="round" stroke-linejoin="round">'+base+body+head+accessory(kind,jacket,accent,a)+'</svg>'
}

const cache = new Map<string,string>()
export function portraitUrl(id:string) {
  const entry = portraits.get(id)
  if (!entry) return ''
  let url = cache.get(id)
  if (!url) {
    url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(illustration(entry))
    cache.set(id,url)
  }
  return url
}
