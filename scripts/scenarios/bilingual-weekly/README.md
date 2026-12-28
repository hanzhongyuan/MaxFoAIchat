# 溪港第18周中英周报合稿

在仓库根目录用 Node.js 24 运行 `node scripts/scenarios/bilingual-weekly/run.ts`。本地脚本使用两个隔离账号、两台产品 Session、嵌入式协作服务和进程内文件桥。每次创建独立的 `artifacts/bilingual-weekly/round-*`，先写入 `frozen.json`，再注册临时账号。脚本只把合成业务数据交给模型，账号配置放在一次性临时目录，正常退出时清理。

## 复跑

1. 出现模型请求后，仅把对应的 `requests/auxiliary-*.json` 交给该轮独立代答人。只按里面的 `input.messages` 作答，以 UTF-8 原文新建终端指定的 `answers/auxiliary-*.md`。不得提前写入或改写答卷。一共四次，按依赖依次产生。不要让代答人阅读其他文件。
2. 群主派工中文预估稿，再用同一小群委托另一账号的英文智能体。两次英文委托分别由双方批准，仅授权翻译当前中文稿。每次都由原派工账号合稿，只拼接产品实际收到的中文和英文。预估合稿验收后留档，由群主提出分歧并裁定按签收量重写，完成后再次委托英文。
3. 当出现 `review.json`，扮演群主的复核人核对标题、各站数量、合计、领先站点、差值、引用、交付文件名和交付前目录。确认无误后在同一轮次目录新建 `confirm.txt`，内容为 `APPROVE ` 加上复核稿的 SHA-256。拒绝时中断脚本。复核确认只控制演练是否继续，产品本身仍需收到群主的验收和交付指令。该动作不代表真实用户签字。
4. 查看 `score.json` 和 `official/`。离线执行 `node scripts/scenarios/bilingual-weekly/verify.ts round-目录后缀`，复核传输编号、完整请求体、实收快照、四份原答、任务、来源、两版正文、两次授权、拒绝回执、合稿确认和实际文件。核对通过但仍存在旧标题时，输出 `evidenceVerified: true`、`passed: false`，退出码 1。脚本不会自动修复、覆盖首轮或调整预设标准。

## 修后复核

[round-KFgkYc](../../../artifacts/bilingual-weekly/round-KFgkYc/score.json) 在修复后新建两个测试账号，重新派发四份请求，逐项核实与首轮材料一致后重放原实收答卷。群主再次单独确认合稿。运行器和 `node scripts/scenarios/bilingual-weekly/verify.ts round-KFgkYc` 均退出 0。冻结文件的摘要在本轮没有变化。

- [重登记录](../../../artifacts/bilingual-weekly/round-KFgkYc/11-reopened.json)中，任务的当前裁定在中文重写、合稿、验收、交付和重登五个阶段都可见。第 6 至 10 条群消息依次撤回旧稿、提示候选、保存合稿、验收、交付，均以“群主裁定 · 本周改按签收量，引用签收单号。”开头。原派工和预估版仍可追溯。
- [正式文件](../../../artifacts/bilingual-weekly/round-KFgkYc/official/溪港第18周签收量周报-中英.md)与首测的签收合稿字节相同。两站签收 59、66 箱，合计 125 箱。两种语言都以河湾领先 7 箱，并引用 S-SQ18、S-HW18。
- 主项目群只有派工人一名真人。第二个账号以共享英文智能体在任务小群中受托。主项目群另有真人时的通知内容和浏览器渲染均未在此轮验证。

## 首测结果

| 轮次 | 性质 | 实际结果 |
| --- | --- | --- |
| [round-t0XvNN](../../../artifacts/bilingual-weekly/round-t0XvNN/score.json) | 四次独立答卷 | 实际交付核实通过，验收与交付通知沿用预估口径。运行结束时检测到 `src/app/automation/index.ts` 磁盘摘要变化 |
| [round-8eLMUR](../../../artifacts/bilingual-weekly/round-8eLMUR/score.json) | 新进程、新账号、原始答卷重放 | 同样复现，冻结文件摘要无漂移 |

预估版合计 159 箱，松桥领先 13 箱。签收版合计 125 箱，河湾领先 7 箱。原派工方两次委托同一小群的英文智能体，分开授权。两种语言的标题、数字、领先方向以及来源均已同步更新。两次访客验收、一次旧稿交付、一次过期版本验收、一次未验收交付均被拒绝。两次完整演练各仅交付一份文件。两份文件的 SHA-256 相同，为 `d3876b71dcab2457676069058b59d89559678e32dec248a29901943fb19f05f0`。

- [首测实际交付文件](../../../artifacts/bilingual-weekly/round-t0XvNN/official/溪港第18周签收量周报-中英.md)
- [原稿及来源](../../../artifacts/bilingual-weekly/round-t0XvNN/03-bilingual-estimate.json)
- [中文重写稿与新裁定](../../../artifacts/bilingual-weekly/round-t0XvNN/06-zh-signed.json)
- [签收双语合稿](../../../artifacts/bilingual-weekly/round-t0XvNN/08-bilingual-signed.json)
- [重登后的任务、裁定和群消息](../../../artifacts/bilingual-weekly/round-t0XvNN/11-reopened.json)

### 定位步骤

1. 在项目大群按预估量派工，中文候选为 v1。群主通过 `project.revise` 追加获准的英文稿，验收 v2，暂缓交付。
2. 对 v2 依次调用 `project.openDispute` 和 `project.resolveDispute`，裁定改用签收量，并启用 `needsRevision`。新任务 v3 的 `revisionDecision` 可见，但第 7 条候选消息已沿用“签收量暂不入稿”。
3. 群主对新任务 v3 再调用一次 `project.revise` 追加英文。v4 的 `revisionDecision` 消失，`disputes` 仍保存 v2 的原裁定。第 8 条保存提示和第 9、10 条验收与交付消息继续复述旧要求。重登后状态一致。

首测时 [governance.ts](../../../src/app/automation/governance.ts) 的 `revisionInstructions` 用最近一次 `priorSubmissions` 的版本查询分歧。合稿后最近版本变为 v3，裁定仍绑定 v2。[自动化服务](../../../src/app/automation/index.ts) 同时用此查询提供界面裁定，发送通知时直接引用原派工标题。根据当时 [任务列表](../../../ui/components/Tasks.vue) 和 [详情页](../../../ui/components/TaskDetail.vue) 源码，缺少当前裁定会让标题和默认文件名回退到原派工。此次验证使用 Session，没有点击浏览器界面。实际交付时明确填写了签收文件名。

## 重放与边界

`node scripts/scenarios/bilingual-weekly/replay.ts round-t0XvNN` 启动新的产品会话。四次新请求必须与首测逐项一致，仅忽略附件证据头中的随机文件标识和与新消息编号绑定的版本摘要。整份 CSV、系统提示、当前要求、工具定义和历史候选都参加比较。通过后才把原实收字节写入新答卷，随后仍须重新核对 `review.json` 并确认合稿。重放目录有 `REPLAY.json`，不增加独立作答次数。产品或请求有实质变化时应另开独立答卷。

执行 `node --test scripts/scenarios/bilingual-weekly/grade.test.ts` 可检查离线评分是否拒绝过时标题、旧明细、差值、过时来源、缺行和内部货位。这些变体只测试评分逻辑。

`round-BkriyW` 是重放器联调，第一份请求的附件版本摘要不同，已中断且未使用答卷。`round-MLquXQ` 是主动取消与临时账号清理验证。两者均不计入产品结果。
