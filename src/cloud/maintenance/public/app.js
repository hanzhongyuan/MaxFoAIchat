'use strict'

const $ = id => document.getElementById(id)
const text = (id, value) => { $(id).textContent = value }
const visible = (id, yes) => { $(id).hidden = !yes }
const on = (id, run) => { $(id).onclick = run }
const token = location.hash.slice(1) || sessionStorage.getItem('maintenance')
history.replaceState(null, '', '/')
window.addEventListener('hashchange', () => { if (location.hash) location.reload() })
if (token) sessionStorage.setItem('maintenance', token)
const dbName = name => name === 'postgres' ? 'PostgreSQL' : 'SQLite'
const date = value => new Date(value).toLocaleString('zh-CN', { hour12: false })
function size(bytes) {
  const i = bytes > 0 ? Math.min(5, Math.floor(Math.log2(bytes) / 10)) : 0
  return (bytes / 1024 ** i).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) +
    ' ' + ['B', 'KB', 'MB', 'GB', 'TB', 'PB'][i]
}
const labels = {
  backup: '正在备份', restore: '正在恢复', verify: '正在校验', resume: '正在解除停写', upload: '正在上传',
  mail: '正在验证发信设置',
  reading: '读取数据库', packing: '打包文件', verifying: '校验备份包', uploading: '接收备份包',
  restoring: '导入数据', checking: '核对写入结果', publishing: '完成切换',
  pending: '等待继续恢复', paused: '旧服已停写', missing: '空库待恢复', empty: '数据库为空',
  unavailable: '数据库不可用', used: '已有业务数据', occupied: '数据目录非空',
}
const errors = {
  UNAUTHORIZED: '本次入口无效或已过期。请从维护终端重新打开完整链接。',
  FORBIDDEN: '请使用维护程序给出的本机链接打开此页。',
  NETWORK: '连接已断开，请确认维护程序和本机连接正常。重新连接后会核对执行状态。',
  BACKUP_BUSY: '当前已有操作正在执行，请等待完成。',
  DATABASE_UNAVAILABLE: '数据库连接失败，请检查数据库服务和连接配置。',
  SOURCE_MISSING: '未找到业务数据库，请检查是否连接到正确的旧服。',
  INVALID_STORE: '数据库格式不匹配，请检查服务版本和数据目录。',
  INVALID_ROW: '数据库记录有误，请保留原库并检查数据。',
  ACCESS_DENIED: '维护进程没有访问数据或备份目录的权限。',
  INVALID_DIRECTORY: '请核对业务目录与备份目录，两个目录应分开存放。',
  EMPTY_UPLOAD: '选择的文件为空。',
  BAD_PACKAGE: '无法识别此文件，请使用本程序生成的 .maxfo 备份包。',
  CORRUPT_PACKAGE: '备份包不完整或校验失败。请重新复制原包。',
  PACKAGE_CHANGED: '备份包与确认时不一致。请重新选择并校验。',
  WRONG_PASSPHRASE: '口令不正确或备份包损坏。请核对口令和文件。',
  PASSPHRASE_REQUIRED: '备份口令至少需要 12 个字符。',
  OBJECT_INTEGRITY: '文件缺失或内容不一致。请核对对象目录与备份包。',
  TARGET_NOT_EMPTY: '本机已有数据。为避免覆盖，请使用空数据库和空文件目录。',
  ADMIN_CONFLICT: '本机的管理员设置与备份不一致。请检查 MAXFO_ADMIN_IDS 和管理员文件。',
  CLOUD_BUSY: '数据正在使用或服务已停写。请刷新后重试。',
  COMMIT_UNKNOWN: '数据库提交结果待确认。请用原备份包继续恢复。',
  STORE_MISMATCH: '恢复后的数据与备份不一致，服务仍受保护。请保留现场并排查。',
  RESTORE_PENDING: '本机有未完成的恢复。请使用上次的同一份备份包继续。',
  MIGRATION_PAUSED: '旧服已停写。请在新机打开维护程序恢复。',
  NOT_PAUSED: '当前没有需要取消的迁机。',
  DISK_FULL: '磁盘空间不足，请释放空间后重试。',
  RECORD_TOO_LARGE: '存在超出当前版本限制的数据记录，请保留原库。',
  NO_BACKUP: '找不到所选备份包，请刷新列表。',
  INVALID_NAME: '备份包文件名无效，请使用「选择备份包」导入。',
  SHUTTING_DOWN: '维护程序正在关闭。',
  CLOUD_MAIL_CONFIG_INVALID: '请检查 SMTP 主机、端口、账号、发件地址和授权码。仅支持公网域名和加密连接。',
  CLOUD_MAIL_ENV_LOCKED: '发信服务由服务器环境变量管理，请在服务器上修改。',
  AUTH_EMAIL_UNAVAILABLE: '无法通过安全连接登录邮件服务。请核对服务器地址、端口和授权码，并确认已开启 SMTP。',
}
const explain = code => errors[code] || '操作未完成。请检查可用空间、目录权限和数据库连接后刷新。'
let state, timer, request, seen, restoring, mode, file, downloadFile, localLock = false
let lastList = ''
const eligible = () => state && ['missing','empty','pending'].includes(state.state)
const busy = () => localLock || state?.job?.state === 'running'

async function api(path, payload, binary = false) {
  if (!token) throw new Error('UNAUTHORIZED')
  const headers = { Authorization: 'Bearer ' + token }
  if (payload) headers['Content-Type'] = binary ? 'application/octet-stream' : 'application/json'
  const response = await fetch('/api/' + path, {
    method: payload ? 'POST' : 'GET', headers, cache: 'no-store', redirect: 'error',
    body: !payload || binary ? payload : JSON.stringify(payload),
  }).catch(() => { throw new Error('NETWORK') })
  const data = await response.json().catch(() => { throw new Error('NETWORK') })
  if (!response.ok) throw new Error(data.error)
  return data
}

// Let the browser stream a large file straight to disk. Never put the access link in a query string.
function download(name) {
  const form = document.createElement('form')
  form.method = 'POST'
  form.action = '/api/download'
  for (const [key, value] of Object.entries({ token, file: name })) {
    const input = document.createElement('input')
    input.type = 'hidden'
    input.name = key
    input.value = value
    form.append(input)
  }
  document.body.append(form)
  form.submit()
  setTimeout(() => form.remove(), 1000)
}

function message(title, body, options = {}) {
  visible('message', true)
  $('message').className = options.error ? 'notice error' : 'notice'
  text('messageTitle', title)
  text('messageText', body)
  visible('bar', options.running)
  if (options.progress?.total) {
    $('bar').max = options.progress.total
    $('bar').value = options.progress.bytes
  } else $('bar').removeAttribute('value')
  visible('dismiss', !options.running)
  visible('getFile', options.file)
  downloadFile = options.file
  visible('digestBox', options.sha)
  $('digestBox').open = false
  text('digest', options.sha || '')
}
function failed(code) {
  message('操作未完成', explain(code), { error: true })
}
function mailFeedback(value, error = false) {
  text('mailFeedback', value)
  $('mailFeedback').className = error ? 'error' : ''
  visible('mailFeedback', !!value)
}
function notify(job) {
  if (!job) return
  if (job.state === 'running') {
    if (job.kind === 'mail') mailFeedback('正在验证 SMTP 登录，请稍候…')
    const p = job.progress
    const parts = p ? [labels[p.phase], size(p.bytes)] : ['正在准备，请稍候…']
    if (p?.rows) parts.push(p.rows + ' 条记录')
    if (p?.blocks) parts.push(p.blocks + ' 个文件块')
    message(labels[job.kind], parts.join('  ·  '), { running: true, progress: p })
    return
  }
  if (seen === job.id) return
  seen = job.id
  const selected = restoring?.id === job.id ? restoring : null
  restoring = null
  if (job.kind === 'mail') {
    const error = job.state === 'failed'
    const info = error ? '设置未更改。' + explain(job.error) : '已验证 SMTP 登录并启用发信，未发送测试邮件。'
    if (!error) $('mailForm').reset()
    mailFeedback(info, error)
    return message(error ? '发信设置未更新' : '发信设置已启用', info, { error })
  }
  if (job.state === 'failed') return failed(job.error)
  if (job.kind === 'resume') return message('已取消迁机', '旧服已解除停写。如果仍要迁机，请重新制作迁机备份。')
  if (job.kind === 'upload') return message('备份包已上传', '尚未校验。可在本机备份包列表中继续操作。')
  const data = job.result
  const info = [date(data.createdAt), data.accounts + ' 个账号', data.files + ' 个文件', size(data.size)].join('  ·  ')
  if (job.kind === 'backup') {
    return message('备份完成，已通过校验', info, { sha: data.sha256, file: data.file })
  }
  if (job.kind === 'restore') {
    return message('恢复完成，数据核对通过', info + '。请启动云服务，验证原账号和附件后再切换域名。', { sha: data.sha256 })
  }
  message('备份包校验通过', info, { sha: data.sha256 })
  if (selected && eligible()) confirmRestore(data, selected.passphrase)
}

function node(tag, value, className) {
  const el = document.createElement(tag)
  el.textContent = value
  if (className) el.className = className
  return el
}
function library() {
  const list = state?.files || []
  const key = JSON.stringify([list, eligible(), busy(), !!state])
  if (lastList === key) return
  lastList = key
  const rows = list.map(item => {
    const row = node('div', '', 'row'), info = node('div', '', 'info')
    const icon = node('div', '', 'icon')
    icon.append($('empty').firstElementChild.cloneNode(true))
    const name = node('b', item.file)
    name.title = item.file
    info.append(name, node('small', date(item.modifiedAt) + '  ·  ' + size(item.size)))
    const links = node('div', '', 'links')
    const button = (label, run, disabled) => {
      const b = node('button', label, 'link')
      b.disabled = !!disabled
      b.onclick = run
      links.append(b)
      return b
    }
    button('下载', () => download(item.file))
    button('校验', () => open('verify', item.file), busy())
    const restore = button(state.pending ? '继续恢复' : '恢复', () => open('restore', item.file), busy() || !eligible())
    if (!eligible()) restore.title = '仅可在空服务器恢复'
    row.append(icon, info, links)
    return row
  })
  text('count', rows.length)
  $('list').replaceChildren(...rows)
  visible('empty', !rows.length)
  $('empty').lastElementChild.textContent = state ? '暂无备份包' : '等待连接维护程序'
}

function render() {
  const s = state?.state
  $('migrate').disabled = $('backup').disabled = busy() || !['used','empty'].includes(s)
  $('choose').disabled = !state || busy()
  $('resume').disabled = busy()
  text('database', state ? dbName(state.database) : '')
  text('disk', state ? '备份盘可用 ' + size(state.freeBytes) : '')
  text('connection', !state ? '未连接' : busy() ? '操作中' : labels[s])
  const warning = ['unavailable','paused','pending','occupied'].includes(s)
  $('connection').className = 'state ' + (!state || warning ? 'attention' : 'good')
  const warn = !busy() && warning
  visible('warning', warn)
  visible('resume', warn && s === 'paused')
  if (warn) {
    text('warningTitle', labels[s])
    text('warningText', s === 'paused' ? '下载迁机包，在新机恢复。切换域名后请让旧服保持停写。'
      : s === 'pending' ? errors.RESTORE_PENDING : s === 'occupied' ? errors.TARGET_NOT_EMPTY : errors.DATABASE_UNAVAILABLE)
  }
  text('target', ['used','paused','occupied'].includes(s) ? '本机已有数据，只能上传校验。请在空服务器上恢复。'
    : s === 'pending' ? '请选择原来的备份包继续恢复。' : '先校验备份包，再确认恢复。仅可写入空服务器。')
  const mail = state?.mail
  const locked = mail?.source === 'env'
  text('mailState', !mail ? '状态未知' : mail.source === 'invalid' ? '配置异常'
    : !mail.enabled ? '未启用' : locked ? '已启用 · 环境变量' : '已启用 · 本机')
  $('mailState').className = 'state ' + (mail?.enabled ? 'good' : 'attention')
  $('mailFields').disabled = !mail || locked || state.paused || state.pending || busy()
  visible('mailForm', !locked)
  if (!mail || locked) $('mailForm').reset()
  visible('mailHelp', !locked)
  visible('mailLocked', locked)
  library()
}
function schedule() {
  clearTimeout(timer)
  if (token) timer = setTimeout(refresh, busy() ? 480 : 7000)
}
async function refresh() {
  if (request) return request
  request = (async () => {
    try {
      const data = await api('status')
      const reconnect = !state
      state = data
      if (reconnect) { seen = undefined; visible('message', false) }
      if (!localLock || data.job?.state === 'running') {
        if (restoring && data.job?.id !== restoring.id) restoring = null
        notify(data.job)
      }
    } catch (e) {
      state = restoring = null
      if (e.message === 'UNAUTHORIZED') sessionStorage.removeItem('maintenance')
      message('维护程序未连接', explain(e.message), { error: true })
    } finally {
      request = null
      render()
      schedule()
    }
  })()
  return request
}
async function run(kind, payload, review = false) {
  if (busy()) return
  localLock = true
  render()
  message(labels[kind], '正在准备，请稍候…', { running: true })
  schedule()
  let error, uploaded
  try {
    const response = await api(kind, payload, kind === 'upload')
    if (kind === 'upload') uploaded = response.file
    else {
      const job = response.job
      if (review) restoring = { id: job.id, passphrase: payload.passphrase }
      if (state) state.job = job
      notify(job)
    }
  } catch (e) { error = e.message }
  finally {
    if (request) await request
    localLock = false
    await refresh()
  }
  if (error) {
    if (kind === 'mail') mailFeedback(explain(error), true)
    failed(error)
  }
  if (uploaded && state && !busy()) open(eligible() ? 'restore' : 'verify', uploaded)
}

let confirmed
const dialog = $('work')
function clearSecret() {
  $('password').value = $('again').value = ''
  $('password').type = 'password'
  $('password').readOnly = false
  $('saved').checked = false
  text('show', '显示')
  text('copy', '复制口令')
  visible('generated', false)
  confirmed = null
}
function close() {
  clearSecret()
  dialog.close()
}
function open(action, name) {
  clearSecret()
  mode = action
  file = name
  const backup = mode === 'backup', resume = mode === 'resume', guide = mode === 'guide'
  const migration = $('migrate').checked
  const titles = { backup: migration ? '迁机备份' : '日常备份', resume: '取消迁机并恢复旧服', verify: '校验备份包',
    restore: '校验并准备恢复', confirm: state?.pending ? '继续上次恢复' : '确认恢复到本机', guide: '迁机指南' }
  text('title', titles[mode])
  text('summary', backup ? (migration
    ? '请先确认旧服已升级到支持停写的版本。开始后会暂停访问，备份成功后旧服保持停写。'
    : '创建一个加密备份包，完成后自动校验。旧服保持运行。')
    : resume ? '仅当新机还没有接收任何新数据时，才能重新启用旧服。请先关闭新机的云服务，避免两台机器分别写入。'
    : name || '')
  visible('summary', !guide)
  visible('guide', guide)
  visible('review', mode === 'confirm')
  visible('fields', backup || mode === 'verify' || mode === 'restore')
  visible('repeat', backup)
  visible('reminder', backup)
  visible('random', backup)
  visible('issue', false)
  visible('cancel', !guide)
  text('ok', ({ backup: migration ? '停写并备份' : '开始备份', resume: '恢复旧服读写',
    restore: '先校验', confirm: state?.pending ? '继续恢复' : '确认恢复', verify: '开始校验', guide: '知道了' })[mode])
  if (!dialog.open) dialog.showModal()
  if (!$('fields').hidden) $('password').focus()
  else if (!guide) $('cancel').focus()
}
function confirmRestore(result, passphrase) {
  open('confirm', result.file)
  confirmed = { passphrase, expectedSha256: result.sha256 }
  const values = [
    ['备份类型', (result.migrate ? '迁机备份' : '日常备份') + ' · ' + dbName(result.database)],
    ['创建时间', date(result.createdAt)],
    ['数据量', result.accounts + ' 个账号、' + result.files + ' 个文件、' + result.rows + ' 条记录'],
    ['恢复目标', '本机 · ' + dbName(state.database)],
    ['SHA-256', result.sha256],
  ]
  $('facts').replaceChildren(...values.flatMap(([label, value]) => [node('dt',label), node('dd',value)]))
  text('impact', result.migrate ? '请保持旧服停写。核对创建时间和校验值后再恢复。'
    : '这是日常备份。账号、权限、会话和消息都会回到备份时的状态，备份后发生的变化不会带过来。')
}

on('backup', () => open('backup'))
on('resume', () => open('resume'))
on('help', () => open('guide'))
on('refresh', refresh)
on('getFile', () => download(downloadFile))
on('dismiss', () => visible('message', false))
on('cancel', close)
on('cancelTop', close)
dialog.oncancel = clearSecret
window.addEventListener('pagehide', () => { clearSecret(); restoring = null; $('mailForm').reset() })
$('mail').ontoggle = () => { if (!$('mail').open) $('mailForm').reset() }
$('mailForm').oninput = event => {
  if (event.target !== $('mailPassword')) $('mailPassword').value = ''
  mailFeedback('')
}
$('mailForm').onsubmit = event => {
  event.preventDefault()
  if ($('mailFields').disabled || busy()) return
  const config = {
    host: $('mailHost').value.trim(), port: Number($('mailPort').value), user: $('mailUser').value.trim(),
    from: $('mailFrom').value.trim(), password: $('mailPassword').value,
  }
  $('mailPassword').value = ''
  mailFeedback('正在验证 SMTP 登录，请稍候…')
  run('mail', config)
}
$('migrate').onchange = () => text('mode', $('migrate').checked
  ? '开始后旧服暂停访问，备份成功后保持停写。'
  : '日常备份期间，用户可以继续使用。')
on('show', () => {
  const reveal = $('password').type === 'password'
  $('password').type = reveal ? 'text' : 'password'
  text('show', reveal ? '隐藏' : '显示')
})
on('random', () => {
  clearSecret()
  $('password').value = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(21))))
    .replaceAll('+','-').replaceAll('/','_')
  $('password').type = 'text'
  $('password').readOnly = true
  text('show', '隐藏')
  visible('repeat', false)
  visible('generated', true)
  visible('issue', false)
})
on('copy', async () => {
  try {
    await navigator.clipboard.writeText($('password').value)
    text('copy', '已复制')
  } catch {
    $('password').select()
    text('copy', '请手动复制')
  }
})
function issue(value) { text('issue', value); visible('issue', true) }
$('form').onsubmit = event => {
  event.preventDefault()
  if (mode === 'guide') return close()
  if (busy() || !state) return issue('请关闭弹窗，等待当前操作完成或重新连接。')
  const passphrase = $('password').value
  if (!$('fields').hidden && passphrase.trim().length < 12) return issue(errors.PASSPHRASE_REQUIRED)
  if (mode === 'backup') {
    if (!$('repeat').hidden && passphrase !== $('again').value) return issue('两次输入的备份口令不一致。')
    if (!$('generated').hidden && !$('saved').checked) return issue('请先保存生成的口令并勾选确认。')
  }
  if (mode === 'confirm' && (!confirmed || !eligible())) return issue('请重新检查本机状态并选择备份包。')
  const reviewed = confirmed
  close()
  if (mode === 'backup') return run('backup', { migrate: $('migrate').checked, passphrase })
  if (mode === 'resume') return run('resume', { confirm: true })
  if (mode === 'confirm') return run('restore', { file, ...reviewed, confirm: true })
  return run('verify', { file, passphrase }, mode === 'restore')
}

function upload(files) {
  if ($('choose').disabled || !files?.length) return
  if (files.length !== 1 || !files[0].name.toLowerCase().endsWith('.maxfo')) return failed('BAD_PACKAGE')
  if (files[0].size > state.freeBytes) return failed('DISK_FULL')
  run('upload', files[0])
}
on('choose', () => $('file').click())
$('file').onchange = () => { upload($('file').files); $('file').value = '' }
document.ondragover = document.ondrop = e => e.preventDefault()
$('choose').ondragover = event => {
  event.preventDefault()
  if (!$('choose').disabled) $('choose').classList.add('over')
}
$('choose').ondragleave = () => $('choose').classList.remove('over')
$('choose').ondrop = event => {
  event.preventDefault()
  $('choose').classList.remove('over')
  upload(event.dataTransfer.files)
}
refresh()
