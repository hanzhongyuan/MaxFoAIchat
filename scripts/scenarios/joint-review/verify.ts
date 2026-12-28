import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { inspectAnswers } from '../../review/fresh.ts'
import type { Question } from '../../review/bridge.ts'

const project = realpathSync.native(resolve(import.meta.dirname, '../../..'))
const roles = ['assistant', 'planning', 'memory', 'knowledge', 'experience', 'audit',
  'architecture', 'harness', 'product', 'verification', 'synthesis']
const goal = '对本轮指定的实现和实测证据独立复核，提出可验证的改进。只对有依据的结论负责。'
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const digest = /^[0-9a-f]{64}$/

// Dispatch and replay must agree on which local materials can be archived.
export function verifySourcePath(file: string) {
  const valid = /^(?:docs|scripts|src|tests|ui)\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.(?:ts|md|csv)$/
  assert.ok(typeof file === 'string' && valid.test(file), '选文不属于允许核对的项目文件')
}

function read(path: string) {
  const file = lstatSync(path)
  assert.ok(file.isFile() && file.size <= 2_000_000 && realpathSync.native(path) === path, '文件无效或被重定向')
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
}

interface Source { file: string, start: number, end: number, sha256: string }
interface Plan {
  group: string, requestBinding: string, answerBinding?: string
  steps: { id: string, title: string, assigneeId: string, dependsOn: string[] }[]
  materials: { role: string, digest?: string, sources?: Source[] }[]
}
interface Receipts {
  group: string, provider: string, captures?: Record<string, string>, externalRequests: number, transmissions: Record<string, string>
  output: { role: string, request: string, version: string, output: string, hash: string }[]
  events: { text: string, at: number }[]
  messages: { seq: number, senderName: string, role: string, text: string }[]
}

// ProjectView omits the event's task id and group posts omit timestamps. Match
// the two ordered streams without deleting reminders or renumbering events.
export function verifyTimeline(steps: { id: string, title: string, version: string }[],
  events: Receipts['events'], messages: Receipts['messages']) {
  const reminder = '请说明当前进度或需要的帮助。'
  const admin = (m: Receipts['messages'][number]) => m?.senderName === 'AI 管理员' && m.role === '管理员'
  assert.equal(events[0]?.text, '本群已配备独立 AI 管理员。')
  assert.ok(events.every((e, i) => Number.isSafeInteger(e.at) && e.at > 0 && (!i || e.at >= events[i - 1].at)),
    '项目事件时间无效或倒序')
  assert.ok(admin(messages[0]) && messages.every((m, i) => m.seq === i + 1), '计划发送人或群消息序号不符')
  const paired = new Map<number, number | null>()
  const tasks = steps.map(({ id, title, version }) => {
    const lifecycle = ['已接手' + title, title + ' 已提交候选，等待验收。', title + ' 已验收。', title + ' 已正式交付。']
    const positions = lifecycle.map(text => events.findIndex(e => e.text === text) + 1)
    assert.ok(positions.every((p, j) => p > 2 && (!j || p > positions[j - 1])), id + ' 项目事件缺失或乱序')
    const prefix = '「' + title + '」' + version + ' '
    const posts = messages.filter(m => m.text.startsWith(prefix))
    assert.deepEqual(posts.map(m => m.text.slice(prefix.length)),
      ['候选稿已生成，请在任务中预览验收。', '已验收，尚未写入正式目录。', '已正式交付。'], id + ' 版本或回执不符')
    assert.ok(posts.slice(1).every(admin), id + ' 验收或交付发送人不符')
    paired.set(positions[0], null) // 接手没有对应的群消息
    posts.forEach((post, j) => paired.set(positions[j + 1], post.seq))
    const { senderName, role } = posts[0]
    return { id, senderName, role, started: positions[0], submitted: positions[1],
      accepted: positions[2], delivered: positions[3] }
  })
  const followUps: { id: string, event: number, seq: number, at: number, elapsedMs: number }[] = []
  const reminded = new Set<string>()
  let seq = 2
  for (let event = 3; event <= events.length; event++) {
    const post = paired.get(event)
    if (post === null) continue
    if (post !== undefined) {
      assert.equal(post, seq++, '群消息与项目事件顺序不符')
      continue
    }
    const { text, at } = events[event - 1]
    assert.equal(text, reminder, '发现未识别或重复的项目事件')
    // One review uses one timestamp and visits all due tasks in plan order.
    // No progress updates or reassignment are part of this scenario.
    const due = tasks.filter(t => t.started < event && event < t.submitted && !reminded.has(t.id) &&
      at - events[t.started - 1].at >= 180_000)
    assert.ok(due.length, '没有符合时间和状态条件的未催办任务')
    for (const [offset, { id, started }] of due.entries()) {
      assert.deepEqual(events[event + offset - 1], { text: reminder, at }, '同次复核的催办数量或时间不符')
      const message = messages[seq - 1]
      assert.ok(admin(message), '催办缺少对应管理员消息')
      const title = steps.find(step => step.id === id)!.title
      assert.equal(message.text, '「' + title + '」' + reminder, '催办目标或文案不符')
      reminded.add(id)
      followUps.push({ id, event: event + offset, seq: seq++, at, elapsedMs: at - events[started - 1].at })
    }
    event += due.length - 1
  }
  assert.equal(events.length, 2 + 4 * steps.length + followUps.length, '项目事件数量不符')
  assert.equal(messages.length, 1 + 3 * steps.length + followUps.length, '群消息数量不符')
  return { tasks, followUps }
}

// Read archives and current source as data. Never import the runner or execute a snapshot.
if (import.meta.main) {
  const round = process.argv[2] ?? 'round-ozdATE'
  const receiptsOnly = process.argv[3] === '--receipts-only'
  assert.ok(/^round-[A-Za-z0-9]{6}$/.test(round) && (process.argv.length <= 3 || (process.argv.length === 4 && receiptsOnly)),
    '请指定一个 round-xxxxxx 目录名，可选 --receipts-only')
  const root = join(project, 'artifacts', 'joint-review', round)
  const archive = (file: string) => read(join(root, file))
  const hasCaptured = !!lstatSync(join(root, 'captured'), { throwIfNoEntry: false })
  for (const folder of ['requests', 'answers', 'reports', ...(hasCaptured ? ['captured'] : [])]) {
    const dir = join(root, folder)
    assert.equal(realpathSync.native(dir), dir)
    assert.equal(readdirSync(dir).length, roles.length, folder + ' 文件数量不符')
  }
  const runner = archive('runner-source.txt'), planText = archive('plan.json'), receiptText = archive('receipts.json')
  const plan: Plan = JSON.parse(planText)
  const receipts: Receipts = JSON.parse(receiptText)
  const { steps, materials } = plan
  const { output, transmissions, events, messages } = receipts
  assert.match(plan.group, uuid)
  assert.equal(plan.requestBinding, 'sha256-transmission-v1')
  assert.equal(receipts.group, plan.group)
  assert.equal(receipts.provider, '本次会话协作测试')
  assert.equal(receipts.externalRequests, 0)
  assert.deepEqual(steps.map(s => s.id), roles)
  assert.deepEqual(materials.map(s => s.role), roles)
  assert.deepEqual(output.map(o => o.role).sort(), [...roles].sort())
  assert.deepEqual(Object.keys(transmissions).sort(), output.map(o => o.request).sort())
  for (const ids of [steps.map(s => s.assigneeId), Object.values(transmissions)]) {
    assert.equal(new Set(ids).size, roles.length)
    for (const id of ids) assert.match(id, uuid)
  }
  const { tasks, followUps } = verifyTimeline(steps.map(({ id, title }) =>
    ({ id, title, version: output.find(o => o.role === id)!.version })), events, messages)

  // A later checkout may differ even when all the original request bytes agree.
  const sources = new Map<string, string>()
  const drift: { file: string, expected: string, current: string | null }[] = []
  const currentFiles = new Map<string, string[] | undefined>()
  function compareSource(file: string, expected: string) {
    if (currentFiles.has(file)) return currentFiles.get(file)
    currentFiles.set(file, undefined)
    let text: string
    try { text = read(join(project, file)) }
    catch { drift.push({ file, expected, current: null }); return }
    const current = sha(text)
    if (current === expected) currentFiles.set(file, text.split(/\r?\n/u))
    else drift.push({ file, expected, current })
    return currentFiles.get(file)
  }
  function checkMaterial(content: string, material: Plan['materials'][number]) {
    assert.ok(material.sources?.length && material.digest && digest.test(material.digest))
    const [header, ...body] = content.split('\n')
    assert.equal(header, '【原始证据 task-material@' + material.digest + '】')
    const evidence = body.join('\n')
    assert.equal(sha(evidence), material.digest, material.role + ' 选文摘要不符')
    const sections = evidence.split('\n\n')
    assert.equal(sections.length, material.sources.length)
    material.sources.forEach(({ file, start, end, sha256 }, i) => {
      verifySourcePath(file)
      assert.match(sha256, digest)
      assert.ok(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start)
      if (sources.has(file)) assert.equal(sources.get(file), sha256)
      sources.set(file, sha256)
      const [path, ...lines] = sections[i].split('\n')
      assert.equal(path, file)
      assert.equal(lines.length, end - start + 1)
      const current = compareSource(file, sha256)
      lines.forEach((line, j) => {
        const prefix = (start + j) + ' '
        assert.ok(line.startsWith(prefix), file + ' 选文行号不符')
        if (current) assert.ok(line.slice(prefix.length) === current[start + j - 1], file + ' 选文不符')
      })
    })
  }

  const templates: string[][] = []
  const accepted: string[] = []
  const captureHashes: string[] = []
  const questions = new Map<string, Question>()
  const checked = steps.map(({ id, title, dependsOn }, i) => {
    const synthesis = id === 'synthesis'
    assert.deepEqual(dependsOn, synthesis ? roles.slice(0, -1) : [])
    assert.ok(title.startsWith('【本轮岗位 ' + id + '】'))
    const { request, version, hash, output: file } = output.find(o => o.role === id)!
    assert.match(request, digest)
    assert.match(version, /^v[1-9]\d*$/)
    const stem = id + '-' + request.slice(0, 16)
    const q: Question = JSON.parse(archive('requests/' + stem + '.json'))
    assert.deepEqual([q.role, q.ref, q.reply, q.input.model], [id, request, stem + '.md', receipts.provider])
    assert.equal(sha(JSON.stringify([transmissions[request], id, q.input])), request, id + ' 请求摘要不符')
    questions.set(id, q)
    const input = q.input.messages
    assert.deepEqual(input.map(m => m.role), synthesis ? ['system', 'user'] : ['system', 'user', 'user'])
    let task = title + '\n\n项目目标\n' + goal
    if (synthesis) {
      assert.deepEqual(materials[i], { role: id })
      assert.equal(accepted.length, dependsOn.length)
      task += '\n\n' + accepted.join('\n\n')
    } else checkMaterial(input[1].content, materials[i])
    assert.ok(input.at(-1)!.content === task, id + ' 任务、前置顺序、验收版本或实收正文不符')

    assert.equal(file, 'reports/' + id + '.md')
    const saved = archive('answers/' + q.reply)
    const answer = saved.trim()
    const report = archive(file)
    assert.ok(report && report.trim() === report && sha(report) === hash, id + ' 交付稿与原答复回执不符')
    const captured = hasCaptured ? archive('captured/' + q.reply) : undefined
    if (captured !== undefined) {
      assert.ok(captured.trim() === report && sha(captured.trim()) === hash, id + ' 实收快照与回执不符')
      captureHashes.push(sha(captured))
    }
    const { senderName, role } = tasks[i]
    templates.push([id, senderName, role, input[0].content])
    // The inbox is mutable. Only the receipt-bound report represents the accepted text.
    if (!synthesis) accepted.push('已验收材料 ' + (i + 1) + ' · ' + version + '\n' + report)
    return { ...tasks[i], version, request, hash, answerHash: sha(answer), answerMatches: answer === report,
      savedBytesMatchCapture: captured === undefined ? undefined : captured === saved }
  })

  // The earliest two archives predate receipt-bound raw bytes. Keep their original checks.
  const bound = Object.hasOwn(plan, 'answerBinding') || Object.hasOwn(receipts, 'captures')
  if (bound) {
    const answers = inspectAnswers(root, questions, receipts, plan)
    for (const [i, role] of roles.entries()) {
      const evidence = answers.get(role)?.evidence
      assert.ok(evidence?.origin === 'captured' && evidence.bound && evidence.rawSha256 === captureHashes[i],
        role + ' 实收原件与该请求摘要不符')
    }
  }

  // Captured offline after comparing all eleven system messages with defaultAgent(id).instructions.
  assert.equal(new Set(templates.map(row => row[3])).size, roles.length, '存在重复的系统指令')
  assert.equal(sha(JSON.stringify(templates)), '82b8419d239025d5502e6d20393e33c263a1d639b73ffa3ac74ccec8f6f65c45',
    '岗位、提交人或系统指令与核对过的模板不符')
  assert.equal(events[1].text, goal + ' · ' + steps.map(({ title }, i) =>
    title + '（1 人，' + checked[i].senderName + '）').join('、'))
  assert.equal(messages[0].text, ['工作计划', ...steps.map(({ title, dependsOn }, i) =>
    (i + 1) + '. ' + title + ' · ' + checked[i].senderName +
    (dependsOn.length ? '（等待 ' + dependsOn.length + ' 项前置成果）' : ''))].join('\n'))
  const synthesis = checked.at(-1)!
  const items = checked.slice(0, -1)
  assert.ok(items.every(item => item.accepted < synthesis.started), '汇总接手前仍有分项未验收')
  const pendingDelivery = items.filter(item => item.delivered > synthesis.started).map(item => item.id)
  const fingerprints = { runner: sha(runner), plan: sha(planText), receipts: sha(receiptText) }
  const baseline = new Map([
    ['round-GGJamm', '0e10a273ee7556f688f755310c1f64ede6ed393bf0174c5e22f59492298d5abf'],
    ['round-ozdATE', '37c4e0fbd8f42bd19a37d7b697155a4ea1d0eaf46bce4780f077fb696bf2ce39'],
    ['round-ep2MC8', 'ef25b6a1ee3718cfc34f98bd40f8e8cba6dd499ff8be485d888dd5f83f675cba'],
  ]).get(round)
  if (baseline) {
    assert.equal(sha(JSON.stringify(Object.values(fingerprints))), baseline, '本轮运行器、计划或回执与复核存档不符')
    compareSource('src/app/defaults/index.ts', '68165311f1b54ae514cd9625a4fa3a6e87425b5486c6d914e63481293a465100')
  }
  if (round === 'round-ep2MC8') {
    assert.equal(sha(JSON.stringify(captureHashes)), '355974030d59dd2c0fa53ab93c7140a107fda3da449a323a2be55da5fdc49097',
      '本轮实收快照缺失或字节与复核存档不符')
  }
  compareSource('scripts/scenarios/joint-review/run.ts', fingerprints.runner)
  if (drift.length) console.warn('当前源码已变化或无法读取，历史选文按原请求核对。详见 drift。')
  const answerDifferences = checked.filter(row => !row.answerMatches).map(row => row.id)
  const byteDifferences = hasCaptured ? checked.filter(row => !row.savedBytesMatchCapture).map(row => row.id) : null
  console.log(JSON.stringify({ round, group: plan.group, externalRequests: receipts.externalRequests, receiptsOnly,
    events: events.length, messages: messages.length, followUps,
    receiptBound: bound, capturedVerified: hasCaptured ? checked.length : null, byteDifferences,
    answersMatched: checked.length - answerDifferences.length, answerDifferences,
    templates: templates.length, acceptedAtSynthesis: accepted.length, deliveredAtSynthesis: items.length - pendingDelivery.length,
    pendingDelivery, delivered: checked.length, fingerprints, sources: Object.fromEntries(sources), drift, checked }, null, 2))
  if (answerDifferences.length) {
    console.error(answerDifferences.join('、') + ' 的现存答复与回执对应的交付稿不同。')
    if (!receiptsOnly) process.exitCode = 1
  }
}
