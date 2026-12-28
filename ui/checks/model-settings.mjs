/** Shared Playwright steps. The model list never grants a role by itself. */
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const dialog = page => page.locator('dialog[open]').last()
export const profile = (page, name) => page.getByRole('article', {name, exact: true})
export const roleModel = (page, role) => page.getByRole('combobox', { name: role + '模型', exact: true })
export const roleEffort = (page, role) => page.getByRole('combobox', { name: role + '推理强度', exact: true })

export async function addLocalProfile(page, endpoint, name, effort = 'default') {
  await button(page, '添加模型').click()
  const form = dialog(page)
  await button(form, '本机服务').click()
  await form.getByLabel('模型名称', { exact: true }).fill(name)
  await form.getByLabel('接口地址', { exact: true }).fill(endpoint)
  await form.getByRole('combobox', { name:'默认推理强度', exact:true }).selectOption(effort)
  await button(form, '保存模型').click()
  await form.waitFor({state:'hidden'})
  await profile(page, name).waitFor()
}

export async function saveRoles(page) {
  await button(page, '保存岗位').click()
  await button(dialog(page), '确认保存').click()
  await dialog(page).waitFor({state:'hidden'})
}
