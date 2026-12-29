import { harnessFunction } from '../harness/parts/index.ts'
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadWordVectors } from '../harness/rag/index.ts'

export interface EmbeddingInfo {
  kind: 'builtin' | 'file' | 'unavailable'
  id: string
  dimensions: number
  words: number
  label: string
  warning?: string
}

interface Embeddings {
  info: Readonly<EmbeddingInfo>
  embed(text: string): readonly number[]
}

// One auditable axis per concept. A word in several groups (e.g. "周报") combines
// those directions. This is a small bilingual lexicon, not a learned sentence model.
const concepts = [
  '项目 工程 专案 课题 project projects',
  '任务 工作 委托 工单 事项 task tasks work job assignment',
  '目标 目的 指标 预期 goal goals target objective',
  '计划 规划 方案 安排 策划 排期 plan planning plans schedule roadmap',
  '里程碑 节点 阶段 milestone phase stage',
  '派工 指派 分配 分工 分派 改派 调度 指定 assign dispatch delegate scheduling',
  '负责人 责任人 负责 经办人 主人 所有者 owner assignee lead',
  '团队 成员 同事 伙伴 人员 群成员 team member colleagues staff',
  '协作 合作 配合 协同 共同 collaboration collaborate teamwork',
  '进度 进展 状态 进程 完成度 情况 progress status update',
  '跟进 跟踪 催办 提醒 通知 催促 track followup alert reminder',
  '交期 期限 截止 到期 限期 最晚 交付日 deadline due expiry',
  '风险 隐患 风险点 risk risks',
  '延误 逾期 延期 推迟 滞后 超时 delay delayed overdue timeout',
  '阻塞 障碍 卡住 问题 故障 block blocked issue problem',
  '暂停 停工 暂停执行 暂停工作 搁置 pause hold suspend',
  '继续 恢复 重启 重试 续接 resume continue retry',
  '停止 终止 取消 结束 stop cancel abort',
  '完成 完工 结项 结束 done complete completed finish',
  '待办 未完成 待处理 待确认 pending todo backlog',
  '需求 要求 条件 约束 前提 requirement requirements condition',
  '会议 讨论 会谈 meeting discussion',
  '纪要 记录 日志 会议记录 minutes log notes records',
  '写作 起草 撰写 编写 写 拟稿 草拟 草稿 文案 draft write writing compose',
  '文章 稿件 文稿 正文 内容 文本 文字 article essay text copy manuscript',
  '简短 精简 简洁 简明 精炼 简要 短 字少 concise brief short',
  '详细 详尽 详述 具体 detail details detailed',
  '提炼 总结 摘要 概要 概括 提要 小结 归纳 summary summarize abstract digest',
  '修改 修订 调整 改写 更正 变更 编辑 更新 revise edit modify change update',
  '润色 优化 改进 优化表达 polish improve rewrite',
  '校对 校正 错别字 纠错 proofread proofreading correction',
  '翻译 译文 译成 译为 中译英 英译中 translate translation',
  '中英 中英文 双语 双语版 bilingual',
  '英语 英文 英文版 英语版 中译英 english',
  '中文 汉语 中文版 英译中 chinese',
  '章节 段落 部分 章 节 chapter section paragraph',
  '格式 样式 排版 版式 format formatting layout style',
  '列表 清单 目录 list checklist catalogue catalog',
  '数据 数据集 数值 数字 统计 数据分析 data dataset statistics stats',
  '表格 报表 电子表格 工作簿 工作表 表单 表 spreadsheet excel xlsx csv table sheet 数据表 数据库 database db',
  '行记录 记录 record records row rows',
  '图表 绘图 可视化 图形 趋势图 柱状图 折线图 chart graph plot visualization',
  '统计 计算 计数 数量 字数 长度 总数 多少 count length calculate number quantity',
  '分析 分析报告 研判 解读 数据分析 analysis analyze analyse',
  '报告 汇报 报表 日报 周报 月报 季报 年报 年度报告 分析报告 report reports reporting',
  '日常 每日 每天 日报 daily',
  '每周 本周 上周 周报 周度 weekly week',
  '每月 本月 上月 月报 月度 monthly month',
  '每季 季度 季报 本季度 quarterly quarter',
  '年度 年度报告 年报 每年 今年 去年 annual yearly year',
  '销售 销售额 销售收入 销量 业绩 销售量 sales selling',
  '收入 营收 收益 营业额 营业收入 销售额 销售收入 revenue turnover income',
  '数量 销量 销售量 产量 件数 volume units',
  '客户 顾客 用户 买家 customer client customers user',
  '商品 产品 货品 product goods item',
  '订单 订购 购买 order purchase',
  '价格 单价 价钱 报价 售价 price quote pricing',
  '合同 协议 合约 contract agreement',
  '财务 会计 财报 财政 finance financial accounting',
  '成本 支出 开销 费用 花费 cost costs expense spending',
  '预算 额度 经费 budget quota',
  '利润 盈利 毛利 净利 profit margin',
  '增长 提高 增加 上升 涨幅 提升 growth increase rise',
  '下降 降低 减少 下跌 跌幅 decline decrease drop',
  '对比 比较 差异 同比 环比 compare comparison difference',
  '原因 成因 为什么 理由 reason cause why',
  '汇总 合计 统计 总计 求和 聚合 总额 sum total aggregate',
  '付款 支付 付费 结算 扣费 payment pay paid billing',
  '门店 分店 店铺 店面 store branch shop',
  '核对 复核 检查 审查 审核 核实 校验 验证 验收 review check verify verification validate',
  '验收 检验 验证 接收 acceptance inspection validation',
  '标准 规范 准则 判据 标准化 criteria standard specification',
  '审批 批准 同意 确认 核准 approve approved approval confirm',
  '通过 合格 达标 满足 符合 成功 pass passed success',
  '拒绝 驳回 否决 否定 不同意 reject deny denied',
  '错误 失败 不合格 不通过 异常 缺陷 error failure failed bug',
  '证据 依据 回执 凭据 证明 evidence receipt proof',
  '成果 交付 交付物 成品 产物 结果 deliver delivery deliverable result output',
  '提交 上交 提交物 发布 submit submission publish release',
  '发送 发出 外发 转发 send forward',
  '保留 保存 备份 存档 归档 save backup archive',
  '授权 许可 权限 允许 访问 permission access authorize authorization',
  '撤销 撤回 撤权 废止 revoke withdraw',
  '密码 口令 password passcode',
  '验证码 动态口令 动态码 一次性密码 otp',
  '有效期 时效 失效 作废 过期 多久 expiry expire duration validity',
  '搜索 查询 检索 查找 寻找 search find lookup retrieve query select',
  '读取 阅读 读 查看 打开 read open view 查询 query select',
  '文件 附件 文档 资料 材料 file document attachment docs',
  '导出 下载 输出 export download',
  '导入 上传 输入 import upload',
  '扫描 扫描件 识别 文字识别 提取 ocr scan extract',
  '生成 创建 制作 新建 建立 generate create make',
  '合并 合成 合稿 整合 拼接 merge combine join',
  '版本 修订版 新版 旧版 version revision',
  '记忆 记住 记录 偏好 memory preference remember',
  '经验 案例 教训 做法 experience example lesson',
  '知识 知识库 百科 knowledge',
  '技能 能力 本领 skill skills capability',
  '工具 服务 函数 tool tools function service',
  '智能体 助手 代理 智能助手 agent assistant',
  '管理员 群主 调度器 admin manager administrator',
  '群聊 小群 大群 项目群 群组 group chat channel',
  '消息 聊天 对话 信息 message conversation chat',
  '登录 登陆 登入 login signin',
  '分钟 分钟数 minute minutes min',
  '小时 钟头 hour hours',
  '秒 秒钟 second seconds',
  '汽车 轿车 车辆 car automobile vehicle',
  '图片 照片 图像 image photo picture',
  '邮件 电子邮件 邮箱 email mail',
  '日期 时间 何时 什么时候 date time when',
  '零 〇 zero', '一 壹 one', '二 两 贰 two', '三 叁 three', '四 肆 four',
  '五 伍 five', '六 陆 six', '七 柒 seven', '八 捌 eight', '九 玖 nine',
]

function builtin(): Embeddings {
  const dictionary = new Map<string, Set<number>>()
  const add = (word: string, axis: number) => {
    const indices = dictionary.get(word) ?? new Set<number>()
    indices.add(axis)
    dictionary.set(word, indices)
  }
  concepts.forEach((group, i) => group.split(' ').forEach(word => add(word, i)))
  const units = concepts.length - 10
  // Digits have positional components for the last six places. BM25 always indexes
  // the original literal including punctuation, sign and unit for exact comparison.
  const dimensions = units + 60
  for (let i = 0; i < 60; i++) add('place' + i, units + i)
  for (const [index, word] of [...'十百千万'].entries()) {
    add(word, units + (index + 1) * 10 + 1)
    for (let lower = 0; lower <= index; lower++) add(word, units + lower * 10)
  }
  const rows = [dictionary.size + ' ' + dimensions]
  for (const [word, indices] of dictionary) {
    const vector = Array<number>(dimensions).fill(0)
    for (const i of indices) vector[i] = 1
    rows.push(word + ' ' + vector.join(' '))
  }
  const table = loadWordVectors(rows.join('\n'), () => true)
  return {
    info: Object.freeze({
      kind: 'builtin', id: 'lexicon/1/' + table.id, dimensions,
      words: dictionary.size - 60, label: '内置中英文近义词表',
    }),
    embed(text) {
      const terms = text.normalize('NFKC').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[._:/-]+/g, ' ')
      const tokens = terms.replace(/\d+/g, digits => {
        const terms = [...digits.slice(-6)].reverse().map((d, i) => 'place' + (i * 10 + Number(d)))
        return ' ' + terms.join(' ') + ' '
      })
      return table.embed(tokens)
    },
  }
}

const maxBytes = 64 * 1024 * 1024

function unavailable(warning: string): Embeddings {
  return {
    info: Object.freeze({
      kind: 'unavailable', id: '', dimensions: 0, words: 0,
      label: '仅关键词检索', warning: warning + '。当前仅检索关键词。',
    }),
    embed: () => [],
  }
}

function fromFile(path: string): Embeddings {
  // Refuse URL, UNC, device paths and named pipes before attempting any file access.
  if (/^[\\/]{2}|^[a-z]+:\/\//i.test(path)) return unavailable('仅支持本机向量文件')
  const file = resolve(path)
  if (/^[\\/]{2}/.test(file)) return unavailable('仅支持本机向量文件')
  const original = lstatSync(file)
  if (!original.isFile()) return unavailable('请选择普通本机向量文件')
  if (original.size > maxBytes) return unavailable('向量文件超过 64 MiB')
  const fd = openSync(file, 'r')
  try {
    const before = fstatSync(fd)
    if (!before.isFile() || before.size > maxBytes || before.dev !== original.dev || before.ino !== original.ino) {
      return unavailable('向量文件已变更，请重新启动宿主')
    }
    // Bound the read even if another process appends to the file while loading it.
    const buffer = Buffer.alloc(before.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, null)
      if (!read) break
      offset += read
    }
    const after = fstatSync(fd)
    if (offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      return unavailable('加载时向量文件发生变化，请重新启动宿主')
    }
    const data = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset))
    const model = loadWordVectors(data, () => true)
    const words = Number(/^\s*(\d+)/.exec(data)?.[1])
    return {
      info: Object.freeze({
        kind: 'file', id: model.id, dimensions: model.dimensions, words, label: '本机自选词向量表',
      }),
      embed: model.embed,
    }
  } finally {
    closeSync(fd)
  }
}

// Pin one revision for the lifetime of the host so a search cannot mix models.
let loaded: Embeddings | undefined
function current(): Embeddings {
  if (loaded) return loaded
  const path = process.env.MAXFO_VECTORS_FILE?.trim()
  try {
    return loaded = path ? fromFile(path) : builtin()
  } catch {
    // Never include a private path, input word or system exception in client diagnostics.
    return loaded = unavailable('词向量表读取失败，请检查本机路径和 UTF-8 word2vec 格式')
  }
}

/** For local, already authorized query and catalogue text only. */
function builtinEmbed(text: string): readonly number[] { return current().embed(text) }
export function embeddingInfo(): Readonly<EmbeddingInfo> { return current().info }

export const embed = harnessFunction('embed', builtinEmbed, import.meta.url)
