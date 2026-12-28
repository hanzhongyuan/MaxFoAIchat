# P24 记忆与调度组件联合更换

在 Windows、Node.js v24.19.0 和临时 SQLite 账号库上，15 个文件共 **155 项通过，0 项跳过**。其中工作台和加密记忆分区联合测试 4 项，项目调度切换 5 项，无头组合 6 项，回执匹配器 7 项。其余测试覆盖相关模块回归。验收依据见 [P24](../../20-产品设计/20261227-首版验收场景.csv#L25) 和 [Q-12](../../11-首版方案与1.1复核处理.md#L31)。

## 工作台怎么切换

真人群主在活动项目群或任务小群打开[本群组件](../../ui/components-switch/ComponentSwitch.vue)，核对当前和目标方案，勾选确认。[工作台](../../src/host/desk.ts)按 `components.replace` 命令检查群主身份、项目状态和明确确认，再由[记忆库](../../src/host/library.ts)核对群成员版本、同步位置、本机调度权和组件代次。尚未指定调度设备的项目会按原调度流程申领资格。

| 本机本群的方案 | 记忆检索 | 已就绪任务的领取顺序 |
| --- | --- | --- |
| 默认方案 `scan` | 使用原有的关键词与向量混合检索 | 沿用计划顺序 |
| 近期修订与交期优先 `priority` | 保留精确命中和置顶顺序，其余命中按最近入库的修订优先 | 先到期的先领，同期保持计划顺序，未设交期的排在最后 |

两种方案使用同一套成员资格、签名提案和群主确认流程。向量不可用时沿用原检索降级规则。[近期排序实现](../../src/host/library-components.ts)只重排已获授权的命中项。[项目调度](../../src/app/automation/scheduling.ts)只调整可领取任务的顺序，保留依赖和执行资格。首次切换从第 0 代到第 1 代，切回默认方案进入第 2 代。过期页面不能再用旧代次更换。

## 复验结果

| 场景 | 同一次操作中核对的结果 |
| --- | --- |
| [工作台命令及两个项目](../../tests/host-library-components.test.ts) | 缺确认、普通私聊、未知实现和过期版本均被拒。重新打开会话并登录后，中文年报保留选择，英文年报仍为默认方案。 |
| [签名群记忆和暂停任务](../../tests/host-library-components.test.ts) | 群成员提交记忆修订。任务暂停后先确认批准，再联合更换，群消息数不变。重登后原批准只返回原回执，补齐材料与人工恢复仅启动一次新尝试。群主确认建议两次只产生一条签名确认，成员可查两版历史。重送已删除的旧修订未恢复正文。 |
| [授权与故障](../../tests/host-library-components.test.ts) | 运行中的任务、授权期间成员变更、提交时失去调度权、候选检索失败、调度写入后抛错和密封分区写入失败均阻止发布。重登后旧版仍可查原记录。 |
| [项目调度切换](../../tests/app-scheduler-components.test.ts) | 核实真实领取次序、未满足依赖、已消费批准、早到条件凭据和旧执行票据。接管到另一设备时沿用该设备的本地选择。 |
| [独立进程重启和双连接](../../tests/host-component-set.test.ts) | 早到回执先于匹配等待项入库。子进程取回原工作和尝试，补登记等待，成功提交后立即退出。父进程重开库，仅见一次条件解除和一次记忆修订，人工暂停仍在。两条 SQLite 连接先后提交同一对时，第二条收到重复标记。 |
| [公开状态兼容性](../../tests/host-components.test.ts) | 私有投影重建受阻时停止返回旧配对。重启后按公开记录恢复。缺少操作回执、不支持必要版本或隔离试启动失败时，保留可用旧版。 |

## 事务边界和限制

工作台的记忆选择随账号、群和本次成员资格保存在原加密分区。记忆代次、该分区的选择和本机调度选择在同一账号事务内提交，提交成功后才更新内存实例。切换命令本身不发送记忆确认消息。调度权由协作服务核对，首次申领成功后，本地切换失败不会撤销服务端已经授予的资格。

[无头组合](../../src/host/component-set.ts)在独立测试账号上把[回执匹配器](../../src/host/components/index.ts)、任务和记忆放在同一事务域。测试使用合成词向量表和合成批准凭据。工作台继续使用加密分区和签名消息，未向界面开放无头组合的直接写入口。无头子进程中断与工作台重登分别验证。这里的计数只含 Node 测试，[浏览器操作](../../ui/components-switch/components-switch.test.mjs)另测，未覆盖安装包、跨机异构迁移或第三方插件。

## 复跑

在项目根目录执行以下 PowerShell 命令。

```powershell
$cases = @(
  'host-library-components', 'host-component-set', 'host-components', 'app-scheduler-components',
  'host-library', 'host-impact', 'host-control', 'app-waits', 'app-wait-basis',
  'harness-memory', 'harness-roles', 'harness-tasks', 'harness-rag', 'harness-reviewer-resume', 'host-app'
)
$files = $cases | ForEach-Object { "tests/$_.test.ts" }
node --test --test-concurrency=2 @files
node ./node_modules/typescript/bin/tsc --noEmit --pretty false
```
