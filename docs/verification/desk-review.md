# 晨桥发货预览与十一岗联合审查

**同名附件换版后，待发量从 54 册增至 166 册，新标签超出上限 2 字节。** 两轮联合审查各有 11 份交付稿与回执相符。旧轮有 4 份现存答复与交付稿不同，严格核验未通过。以下复核本机留档，时间均为 2026-12-27 UTC。

## 聊天窗口的两次预览

`artifacts/live-desk/run-ldQBe3` 记录了浏览器在真实产品界面发送两版合成 CSV 的过程。只计已付且正常的订单，按馆累加订购减已发，零册也计入标签。两版各有 7 个汉字、4 个分隔符，数字分别占 7 和 9 个字符。按 UTF-8 计算，每个汉字占 3 字节，其他字符各占 1 字节。

| 版本 | 东馆 | 南馆 | 北馆 | 合计 | 字符 / 字节 | 32 字节上限 | 模型请求 |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| 初版 | 22 + 11 = 33 | 15 | 6 | 54 | 18 / 32 | 可用 | 01–04 |
| 更正 | 122 + 15 + 6 = 143 | 13 + 10 = 23 | 0 | 166 | 20 / 34 | 超限 | 05–07 |

三馆分别增 110、增 8、减 6 册，合计增 112 册。首轮用 `find_tool` 搜索、加载定义，次轮直接按名称和服务加载。两轮各调用一次 `text_stats`，共 5 次工具调用，均有后续成功回执。另有 2 次最终答复，共 7 次模型请求。首个请求发出到该版最终答复收到分别用时 55.106 秒、19.888 秒，含本机文件代答等待。

两份附件标识不同，刷新后按原消息下载的摘要分别匹配各版。次轮保留上轮问答，模型请求中只有新版 CSV。两条答复均显示完成，3 张截图摘要相符，浏览器记录无错误。这里只做了预览，未执行发货。

## 两轮联合审查

本机 `artifacts/joint-review/` 下两轮各有 10 个分项和 1 个汇总。各轮均核对了 11 个不同的传输编号、11 份请求和 11 份 v1 交付稿。回执均记录外部模型请求 0 次。下表从首条项目事件计至末次正式交付。

| 轮次 | 起止时间 | 用时 | 事件 / 群消息 | 现答正文与交付一致 | 严格 / 仅回执退出码 |
| --- | --- | ---: | ---: | ---: | ---: |
| 旧轮 `round-ozdATE` | 20:57:44.137–21:02:33.759 | 289.622 秒 | 46 / 34 | 7/11 | 1 / 0 |
| 新轮 `round-ep2MC8` | 21:15:57.359–21:22:18.047 | 380.688 秒 | 48 / 36 | 11/11 | 0 / 0 |

旧轮的 `planning`、`memory`、`verification`、`synthesis` 去除首尾空白后仍与交付稿不同。旧轮未留实收原件，无法据此判断差异由谁、何时造成。`--receipts-only` 仍列出这四项，允许这些差异不影响退出码。

新轮多出的两对记录均为自动催办。按项目事件时间，系统于 21:19:02.412 催办 `memory`，距接手 184.943 秒（事件 34、群消息 23）。系统于 21:20:17.408 催办 `harness`，距接手 180.864 秒（事件 41、群消息 30）。两岗当时均未提交，已达到 180 秒门槛。群消息没有独立时间戳。

两轮汇总接手时均有 10 项已验收、9 项已正式交付。最后交付的分项分别为旧轮 `verification`、新轮 `harness`。按依赖顺序重建的 10 段已验收材料均与各自汇总请求一致。验收记录只证明材料传递与交付，意见是否正确仍需另查。

<details>
<summary>逐岗核对接手至正式交付的秒数</summary>

| 岗位 | 旧轮 | 新轮 |
| --- | ---: | ---: |
| assistant | 41.122 | 41.273 |
| planning | 158.769 | 104.061 |
| memory | 105.633 | 223.588 |
| knowledge | 69.784 | 84.643 |
| experience | 56.217 | 100.645 |
| audit | 71.976 | 79.670 |
| architecture | 65.727 | 50.503 |
| harness | 51.118 | 183.490 |
| product | 44.775 | 70.012 |
| verification | 129.709 | 103.878 |
| synthesis | 88.652 | 118.334 |

按校验输出 `checked` 中各岗的 `started`、`delivered` 序号从 1 起查 `receipts.json` 的 `events`，两条 `at` 相减再除以 1000。各岗时间重叠，不能相加作为整轮用时。

</details>

## 签收原件能核对到哪一步

- **旧档**没有 `captured/`。只能将现存 `answers/` 去除首尾空白后与交付稿和正文摘要 `output[].hash` 比较。
- **过渡档**保留实收文件。联合审查新轮的 11 份原件与现存答复逐字节相同，且通过校验器另存的整组摘要核对。当轮回执没有逐请求的实收字节摘要。
- **新签收**由[本机审查流程](../../scripts/review/README.md)在计划声明 `answerBinding=sha256-capture-v1`，回执 `captures[完整请求引用]` 记录原始字节的 SHA-256，包含 BOM、换行及首尾空白。缺件或摘要不符时核验失败。聊天演练的 `captured/*.json` 保存收发摘要和模型响应，两类留档格式不同。

自修历史截至 `fix-filelabel-EEKlLP` 共 57 轮、75 份答复，旧档 71 份、过渡档 3 份、新签收 1 份，不含两轮联合审查。留有原件的 4 份都与现存答复逐字节相同。此次新签收的实收字节摘要和交付正文摘要分别复算相符。本机摘要只能核对档案一致性，无法证明代答人身份或外部模型性能。

## 只读复验

在持有原档的仓库根目录使用 Node.js 24.15 至 24.x。下列 PowerShell 命令只显示核验摘要。旧轮严格核验预期返回 1。若当前源码与当时选文有差异，[联合审查校验器](../../scripts/scenarios/joint-review/README.md)会另列 `drift`，以原请求核对历史材料。

```powershell
node scripts/scenarios/live-desk/browser.mjs --verify artifacts/live-desk/run-ldQBe3 | ConvertFrom-Json | Format-List complete,passed
node scripts/scenarios/joint-review/verify.ts round-ep2MC8 | ConvertFrom-Json | Format-List delivered,answersMatched,capturedVerified,followUps
node scripts/scenarios/joint-review/verify.ts round-ozdATE | ConvertFrom-Json | Format-List delivered,answersMatched,answerDifferences
$LASTEXITCODE
node scripts/scenarios/joint-review/verify.ts round-ozdATE --receipts-only | ConvertFrom-Json | Format-List delivered,answersMatched,answerDifferences
$LASTEXITCODE
(node scripts/review/history.ts --json | ConvertFrom-Json).totals | Format-List rounds,answerEvidence
```
