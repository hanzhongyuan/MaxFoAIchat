// Runs inside the packaged renderer with Node disabled. Only state is queried
// directly. All edits, account changes and file operations go through the UI.
export async function exercise(register, password, sample) {
  const { stage, request, report, file, group, allowedRoot } = sample
  const username = '便携简报试用员'
  const modal = 'dialog[open]'
  const all = selector => [...document.querySelectorAll(selector)].filter(node => node.getClientRects().length)
  const one = selector => all(selector)[0]
  const text = node => node?.textContent.trim()
  const label = node => node.getAttribute('aria-label') || text(node)
  const button = (name, scope = '') => all(scope + ' button').find(el => label(el) === name)
  const check = value => { if (!value) throw Error('check') }
  let step = '本机登录页与隔离'
  const passed = []
  function begin(next) { passed.push(step); step = next }
  async function wait(query) {
    const end = Date.now() + 25_000
    while (Date.now() < end) {
      const value = query()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 80))
    }
    throw Error('timeout')
  }
  async function click(name, scope) {
    const el = await wait(() => {
      const node = button(name, scope)
      return node && !node.disabled && node
    })
    el.click()
  }
  async function fill(selector, value) {
    const input = await wait(() => one(selector + ':enabled'))
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  async function state() {
    const response = await fetch('/api', {
      method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'state', input: {} }),
    })
    const { data } = await response.json()
    check(response.ok && data.mode === 'embedded')
    return data
  }
  const preview = () => one(modal + ' [aria-label="候选稿正文"]')
  function showsReport() {
    const current = preview()
    if (!current) return false
    // Older portable builds show the source. The current preview separates the title and paragraph.
    if (!current.matches('.model-message')) return current.textContent === report
    const [heading, body] = report.split('\n\n')
    return current.querySelector('h1')?.innerText === heading.slice(2) && current.querySelector('p')?.innerText === body
  }
  const status = value => wait(() => all(modal + ' .m-tag').some(el => text(el) === value))
  const promptFolder = async folder => {
    await click('正式交付', modal)
    await wait(() => one(modal + ' input[data-focus]'))
    check(all(modal + ' .m-muted').some(el => text(el) === '写入目录 · ' + folder))
    check(one(modal + ' input[type=checkbox]')?.checked === false)
  }

  try {
    await wait(() => one('input[name=password]'))
    check(text(one('.auth-form .heading p')) === '本机协作服务')
    check(!window.require && !window.process && !document.cookie && window.maxfoDesktop)
    check(!await window.maxfoDesktop.getAutoStart() && !(await state()).session)
    check(register === (stage === 'accept'))
    begin(register ? '注册与两项恢复提示' : '冷启动登录')
    if (register) await click('注册账号')
    await fill('input[name=username]', username)
    await fill('input[name=password]', password)
    await click(register ? '注册并登录' : '登录')
    if (register) {
      await wait(() => all(modal + ' .secret code').length === 2)
      check(['账号恢复码', '历史恢复密钥'].every(title => all(modal + ' strong').some(el => text(el) === title)))
      await click('进入协作台', modal)
    }
    await wait(() => one('nav .self')?.title === username && !one(modal))
    const initial = await state()
    const { accountId, locked } = initial.session
    const folder = initial.settings.workspace
    check(accountId && !locked && initial.settings.model.provider === 'demo')
    check(folder.startsWith(allowedRoot) && /^[a-f0-9]{24}$/.test(folder.slice(allowedRoot.length)))
    if (register) {
      begin('小满模板、离线演示与默认不共享')
      check(initial.conversations.length === 0 && initial.friends.length === 0)
      await click('新建', '.list')
      await click('创建智能体', '.menu')
      const select = await wait(() => one(modal + ' select'))
      select.value = [...select.options].find(opt => text(opt) === '小满 · 通用助手').value
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await wait(() => one(modal + ' input[data-focus]')?.value === '小满')
      check(text(one(modal + ' .model span')) === '离线演示模型')
      check(one(modal + ' input[type=checkbox]')?.checked === false)
      await click('创建', modal)
      await wait(() => text(one('.heading h2')) === '小满' && !one(modal))

      begin('项目群成员与记忆披露')
      await click('群聊', 'nav.rail')
      await click('新建', '.list')
      await click('新建项目群', '.menu')
      await fill(modal + ' input[placeholder="输入群名称"]', group)
      const choices = all(modal + ' .choices label')
      check(choices.length === 1 && text(choices[0]).includes('小满'))
      choices[0].querySelector('input').click()
      const disclosure = await wait(() => one(modal + ' .m-tip input[type=checkbox]'))
      check(!disclosure.checked && button('创建', modal).disabled)
      disclosure.click()
      await click('创建', modal)
      await wait(() => text(one('.heading h2')) === group && !one(modal))

      begin('普通粘贴与点名派工')
      const editor = 'textarea[aria-label="输入消息"]'
      await fill(editor, '@小满 ' + request)
      await wait(() => button('发送') && !button('发送').disabled)
      check(!button('发送并派工'))
      await fill(editor, '')
      await click('指派')
      const person = await wait(() => all('.popover.people button').find(el => text(el.querySelector('b')) === '小满'))
      person.click()
      await fill(editor, request)
      await click('发送并派工')
    } else {
      begin('从群聊找回原项目')
      await click('群聊', 'nav.rail')
      const row = await wait(() => all('.list button.item').find(el => text(el).includes(group)))
      row.click()
      await wait(() => text(one('.heading h2')) === group)
    }
    const expected = { accept: '待验收', deliver: '已验收', reopen: '已交付' }[stage]
    begin('唯一任务卡片与' + expected + '状态')
    await click('任务', '.actions')
    const card = await wait(() => all('button.task').find(el =>
      text(el).includes('小满') && text(el).includes(request) && text(el.querySelector('.m-tag')) === expected))
    check(all('button.task').length === 1)
    card.click()
    await status(expected)
    await wait(preview)

    if (register) {
      begin('演示候选稿与人工修订')
      check(preview().textContent.includes('本地演示候选稿') && preview().textContent.includes(request))
      await click('修订', modal)
      await fill(modal + ' textarea[data-focus]', report)
      await click('保存修订稿', modal)
      await wait(showsReport)
      begin('验收、核对写入目录并取消写入')
      await click('验收通过', modal)
      await status('已验收')
      await promptFolder(folder)
      await click('取消', modal)
    } else if (stage === 'deliver') {
      begin('保留修订稿、手动正式交付')
      check(showsReport())
      await promptFolder(folder)
      await fill(modal + ' input[data-focus]', file)
      await click('确认写入', modal)
      await status('已交付')
    } else {
      begin('正式文件名、修订正文与单独备份')
      check(showsReport())
      check(all(modal + ' p').some(el => text(el).startsWith('正式文件 · ') && text(el).endsWith(file)))
      await click('单独备份', modal)
      await click('确认备份', modal)
      await wait(() => all(modal + ' .m-tip').some(el => text(el) === '备份已核验'))
    }
    await click('关闭', modal)
    await wait(() => !one(modal))
    begin('通用设置与成果目录一致')
    await click('设置', 'nav.rail')
    await click('通用设置', '.mf-side')
    await wait(() => one('#mf-workspace')?.value === folder)
    await click('成果备份', '.mf-side')
    if (stage === 'reopen') {
      begin('从成果备份下载副本')
      await wait(() => text(one('.mf-body .mf-copy h4')) === file)
      await click('下载副本', '.mf-body')
      await wait(() => window.__portableDownloadComplete === true)
    } else {
      begin('无自动备份')
      await wait(() => text(one('.mf-body .mf-empty h3')) === '暂无成果备份')
    }
    begin('退出账号')
    await click('账号与设备', '.mf-side')
    await click('退出登录', '.mf-settings')
    await click('退出登录', modal)
    await wait(() => one('[name=username]') && !one('.workspace'))
    check(!(await state()).session)
    return JSON.stringify({ passed: [...passed, step], accountId, folder })
  } catch {
    // No renderer stacks, state, passwords, recovery material or screenshots.
    return JSON.stringify({ passed, failed: step })
  }
}
