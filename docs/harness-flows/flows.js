const el = id => document.getElementById(id)
function node(tag, text, style) {
  const item = document.createElement(tag)
  if (text) item.textContent = text
  if (style) item.className = style
  return item
}
function link(label, href, style) {
  const item = node('a', label, style)
  item.href = href
  return item
}

const groups = Object.groupBy(Object.entries(window.partFlows), ([, row]) => row[1])
const taskKeys = Object.keys(window.taskFlows)
const choice = el('chooser')
const view = el('diagram')
const part = key => '#part/' + key
const task = key => '#task/' + key
function selectDiagram() {
  const [kind, key] = location.hash.slice(1).split('/')
  const isPart = kind === 'part'
  const names = isPart ? window.partFlows : window.taskFlows
  const id = Object.hasOwn(names, key) ? key : isPart ? 'AgentLoop' : taskKeys[0]
  const [label, caption, source, sequence, result] = names[id]
  document.title = label + ' · Harness 工作流程'
  el('label').textContent = isPart ? '选择部件' : '选择任务'
  el('components').setAttribute('aria-current', isPart ? 'page' : 'false')
  el('tasks').setAttribute('aria-current', isPart ? 'false' : 'page')
  const buildHash = isPart ? part : task
  el(isPart ? 'components' : 'tasks').href = buildHash(id)
  choice.replaceChildren()
  if (isPart) {
    for (const [category, entries] of Object.entries(groups)) {
      const opt = node('optgroup')
      opt.label = category
      for (const [name, [title]] of entries) opt.append(new Option(title + ' · ' + name, part(name)))
      choice.append(opt)
    }
  } else {
    for (const name of taskKeys) choice.add(new Option(names[name][0], task(name)))
  }
  choice.value = buildHash(id)
  const heading = node('div', '', 'title')
  heading.append(node('h1', label))
  if (isPart) heading.append(node('code', id))
  view.replaceChildren(heading)
  if (isPart) {
    const links = node('div', '', 'links')
    const dataset = source.startsWith('src/harness/') ? 'src/harness/parts/datasets/' : 'src/host/part-datasets/'
    links.append(node('span', caption), link('实现源码 ↗', '../../' + source),
      link('测试数据集 ↗', '../../' + dataset + id + '.ts'))
    view.append(links)
  } else view.append(node('p', caption, 'caption'))

  const list = node('ol', '', isPart ? 'steps compact' : 'steps')
  const rows = isPart ? sequence.map(step => [step]) : source
  rows.forEach(([title, note, components = [], file, branch], index) => {
    const row = node('li')
    const stage = node('div', '', 'stage')
    const head = node('div', '', 'head')
    head.append(node('span', String(index + 1).padStart(2, '0'), 'num'), node('h2', title))
    if (file) head.append(link('源码 ↗', '../../' + file, 'file'))
    stage.append(head)
    if (note) stage.append(node('p', note))
    if (components.length) {
      const pieces = node('div', '', 'pieces')
      for (const name of components) pieces.append(link(name, part(name)))
      stage.append(pieces)
    }
    row.append(stage)
    if (branch) row.append(node('aside', branch))
    list.append(row)
  })
  view.append(list)
  if (isPart) {
    view.append(node('p', result, 'result'))
    const related = taskKeys.filter(key => window.taskFlows[key][2].some(step => step[2]?.includes(id)))
    if (related.length) {
      const links = node('div', '', 'links')
      links.append(node('span', '关联任务'))
      for (const key of related) links.append(link(window.taskFlows[key][0], task(key)))
      view.append(links)
    }
  }
}
choice.addEventListener('change', () => { location.hash = choice.value })
window.addEventListener('hashchange', () => { selectDiagram(); window.scrollTo(0, 0) })
selectDiagram()
