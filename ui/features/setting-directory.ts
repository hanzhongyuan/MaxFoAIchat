import type { Section } from '../host.ts'
import { customizationMenu } from './custom-fields.ts'
import { roleNames } from './model-options.ts'

export type SettingsTab = Section | 'preferences' | 'backups' | 'customization' | 'projects' | 'harness'
export interface SettingLink {
  tab: SettingsTab
  title: string
  detail: string
  keywords?: string
  key?: string
  selector?: string
}

export const mcpPermissions: SettingLink = {
  tab:'mcp', key:'permissions', title:'自动安装与联网权限', detail:'在线目录、天气数据授权、调研数据授权和项目授权',
  keywords:'MCP 审批 允许 搜索 自动安装 指数 上证 GitHub 开源 公开网页 检索 Codex',
}

// The index contains only public labels, never account data or API credentials.
const indexSettings = (standalone:boolean,menu=customizationMenu(standalone)):SettingLink[] => [
  ...menu.fields.map(field => ({
    tab: 'customization' as const, key: field.key, title: field.name,
    detail: menu.groups.find(group => group.id === field.group)!.name + (standalone ? ' · 本机' : ' · 本机当前账号'),
    keywords: field.keywords,
  })),
  { tab:'preferences', title:'消息通知', detail:'新消息、任务和待办提醒', selector:'[aria-label="消息通知"]' },
  { tab:'preferences', title:'开机自动启动', detail:'Windows 桌面安装版', selector:'[aria-label="开机自动启动"]' },
  { tab:'preferences', title:'正式成果目录', detail:'本机工作区、补丁与文件交付', selector:'#mf-workspace', keywords:'保存 路径 文件夹' },
  { tab:'preferences', title:'临时副本保留天数', detail:'任务结束后的默认保留期限', selector:'[aria-label="临时副本保留天数"]', keywords:'清理 过期' },
  { tab:'preferences', title:'工具重试次数', detail:'可安全重试的临时故障', selector:'[aria-label="工具重试次数"]' },
  { tab:'preferences', title:'技能最大嵌套深度', detail:'技能调用层数', selector:'[aria-label="技能最大嵌套深度"]', keywords:'Skill' },
  { tab:'preferences', title:'经验推荐参数 K', detail:'调整成功和失败经验的排序', selector:'#mf-experience-k', keywords:'推荐分 公式' },
  { tab:'models', title:'模型连接与测试', detail:'添加、编辑或测试可用性', keywords:'API 密钥 key 本地 Codex 地址 模型名称 推理强度' },
  ...Object.entries(roleNames).map(([key, name]) => ({
    tab:'roles' as const, title:name + '岗位', detail:'模型、推理强度、工作指令与历史记录',
    selector:'[aria-label="' + name + '岗位设置"]', keywords:'系统好友 提示词 ' + key,
  })),
  { tab:'agents', title:'智能体能力与个人指令', detail:'逐个编辑功能、工具、技能和模型', keywords:'个性 模板 自定义 头像 创建' },
  { tab:'agents', title:'群管理员能力', detail:'选择项目群或小群，调整管理员派工与工具权限', selector:'[data-setting="managers"]', keywords:'AI 管理员 执行 委托' },
  { tab:'agents', title:'模板库与更新', detail:'查看内置模板、比较版本和手动继承', selector:'[aria-label="搜索模板"]', keywords:'智能体 模版' },
  { tab:'projects', title:'项目调度与组件', detail:standalone ? '选择群聊，管理记忆检索和执行顺序' : '选择群聊，管理调度设备、记忆检索和执行顺序',
    keywords:standalone ? '更换组件 计划 优先级 暂停' : '更换组件 计划 优先级 暂停 备用设备 接管' },
  { tab:'projects', title:'交付授权与周期任务', detail:'选择群聊，打开文件授权和定时安排', keywords:'正式目录 项目 补做 周期 目标' },
  { tab:'memory', title:'长期记忆与确认', detail:'按个人或项目范围查看、编辑和确认', keywords:'删除 修订 冲突 提炼' },
  { tab:'knowledge', title:'知识库资料', detail:'添加、查找、更新和核对知识', keywords:standalone ? '文档 精读 来源' : '文档 同步 精读 来源' },
  { tab:'prompts', title:'提示词与试跑', detail:'修改指令、选择模板和恢复版本', keywords:'Prompt 框架 调试 指令' },
  { tab:'skills', title:'技能管理与发现', detail:'检索、复制、编辑、试跑或回退', keywords:'Skill 自定义 安装 学习' },
  { tab:'tools', title:'工具试用', detail:'查看内置工具和运行示例', keywords:'工具目录 实验室' },
  { tab:'mcp', key:'find', title:'查找并安装工具', detail:'搜索和比较可用服务', keywords:'MCP 工具管理员' },
  mcpPermissions,
  { tab:'mcp', key:'installed', title:'已安装的服务', detail:'按智能体查看和移除工具', keywords:'MCP 卸载' },
  { tab:'mcp', key:'requests', title:'工具申请记录', detail:'查看和处理等待确认的申请', keywords:'MCP 同意 拒绝' },
  { tab:'mcp', key:'manual', title:'手动接入 MCP', detail:'配置和管理本机服务', keywords:'连接 工具地址' },
  { tab:'harness', title:'替换与测试 Harness 部件', detail:'选择本机源码文件，查看实现和测试数据集', keywords:'插件 组件 部件 更换 安装 恢复内置 自定义 测试用例 模板' },
  { tab:'harness', key:'flow', title:'部件与任务流程图', detail:'查看部件内部步骤和任务执行路径', keywords:'工作流 运行循环' },
  { tab:'harness', key:'records', title:'部件操作记录', detail:'查看本机测试结果和切换历史', keywords:'变更 安装 启用' },
  { tab:'backups', title:'成果备份与恢复', detail:standalone ? '查看本机备份和文件清单' : '查看云端备份和恢复清单', keywords:'下载 取回' },
  { tab:'activity', title:'工作记录与导出', detail:'筛选并导出本地记录摘要', keywords:'历史 CSV 操作' },
  { tab:'activity', title:'智能体任务与上下文', detail:'按项目和任务查看执行过程与各轮模型输入', selector:'[data-setting="agent-tasks"]', keywords:'完整上下文 拼装 提示词 模型调用 工具 任务记录' },
  { tab:'account', title:'登录与恢复', detail:'绑定邮箱、修改密码、查看历史恢复密钥', selector:'[data-setting="login"]', keywords:'账号 恢复码 验证' },
  { tab:'account', title:'登录设备', detail:'认可或撤销设备', selector:'[data-setting="devices"]', keywords:'账号 授权' },
]
const entries = indexSettings(false)
const localEntries = indexSettings(true).filter(row=>row.tab!=='account')
const normalize = (text:string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
export function searchSettings(query:string, tabs: readonly { id: SettingsTab, name: string }[], standalone = false) {
  const terms = query.trim().split(/\s+/).map(normalize)
  return (standalone ? localEntries : entries).flatMap(entry => {
    const tab = tabs.find(tab => tab.id === entry.tab)
    if (!tab) return []
    const text = normalize([entry.title, tab.name, entry.detail, entry.keywords].join(' '))
    if (!terms.every(term => text.includes(term))) return []
    const selector = entry.tab === 'mcp' ? '[data-mcp-tab="' + entry.key + '"]' : entry.selector
    return [{ ...entry, selector, category:tab.name, rank:terms.every(term => normalize(entry.title).includes(term)) ? 0 : 1 }]
  }).sort((a,b) => a.rank - b.rank)
}
