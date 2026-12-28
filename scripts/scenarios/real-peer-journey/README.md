# 同名智能体跨账号协作实测

在仓库根目录使用 Node 24 和已安装的本机 Chrome 或 Edge。若浏览器路径特殊，可用 `MAXFO_TEST_BROWSER` 指定。各次运行单独构建前端，证据写入 `artifacts/real-peer-journey/run-*`。会话与浏览器的临时数据在退出时清理。

## 复核已有结果

```powershell
node scripts/scenarios/real-peer-journey/verify.mjs run-qXocSh
node scripts/scenarios/real-peer-journey/verify-invites.mjs run-YWVkIm
node scripts/scenarios/real-peer-journey/verify-paired.mjs run-zTFYRK
```

校验驱动、截图和代答摘要，核对两个视角下的同一消息、发送者、被指派人、引用、五项授权、入群和退出。盘点总数从所发原文抽取四个数量重算。普通交流答复仅核对是否提及授权，具体措辞见原包，不给模型打分。校验通过只能说明不同证据互相吻合，不能独立认证答复来源。

## 再走一次双向互聊和临时协作

```powershell
node scripts/scenarios/real-peer-journey/run.mjs
```

先由两位独立答复者分别负责 A、B。脚本会打印新目录。每人只读所在端的 `requests/NN.json`，按系统与用户消息作答，请求出现后才在相应的 `answers/NN.json` 新建 UTF-8 无 BOM 的单字段对象 `{"answer":"答复正文"}`。等待顺序为 B 01、A 01、B 02。每次最长等候十分钟。不得预填或复用旧答。模型接口由产品调用，传输层只转交答复和保存回执，没有外部模型连接或备用回答。

两人各自经浏览器注册并创建公开同名名片。真人账号确认好友后，发起 AI 好友申请。互聊获准后，用户尝试私聊、复制，再通过互聊窗口用自有 AI 身份发送文本。两条发起消息均由测试者输入。回复由对方宿主自动触发模型请求。群主再创建项目群和任务小群，确认邀请、群记忆和资料。受邀主人被选为模拟付款方，另行确认协作和付款。群主手动邀请后点名派工，核对候选并验收。结束动作由验收触发。

## 对比两个小群的同编号申请

```powershell
node scripts/scenarios/real-peer-journey/compare-invites.mjs
node scripts/scenarios/real-peer-journey/verify-invites.mjs run-XXXXXX
```

最后一条命令改用本次实际目录名。两人只建立真人好友。两个任务小群分别提交同号、同条件申请。受邀人只查看待办。复核两张卡片的正文和无障碍快照，区分内部申请标识和普通用户看到的标识。不执行模型调用，不同意付款。

## 单独验证服务端是否分别处理两份申请

```powershell
node scripts/scenarios/real-peer-journey/api-control.mjs
```

另建两份内存账号，以 `SyncClient` 直接调用 `createCloud`。两个真人好友之间不建立 AI 好友。两份申请同号同条件，只同意其中一份，核对另一份没有继承协作或付款权限，最后分别结束与撤销。记录在 `api-*/api-only.json`，脚本写入后读回复核。全程不经过 UI、HTTP 宿主或模型，不能据此判断界面展示。

## 修复后按界面申请编号选择一份授权

```powershell
node scripts/scenarios/real-peer-journey/paired-approval.mjs
node scripts/scenarios/real-peer-journey/verify-paired.mjs run-XXXXXX
```

先核对两端同为本机代答，只有真人好友，没有 AI 好友。申请人在东馆、北馆各发起一份同号同条件申请。脚本从申请人界面获取两份编号，把东馆编号作为双方已核对的依据，受邀窗口按该编号选取卡片。这里没有模拟口头报号、输入错误或跨设备复制。受邀端看到两个待办时，申请人的三个确认可能还在同步，因此等待两张卡片的状态相同才进行对照。

受邀主人先单独允许协作，再单独确认模拟付款。申请人发出邀请后向东馆成员派工。仅在乙端 `B/requests/01.json` 出现后，由独立答复者按该请求把一份单字段 JSON 答复写入本轮 `B/answers/01.json`。不得复用旧答。验收退出后再对北馆作独立撤销。复核脚本读取旧轮 `run-YWVkIm` 的未改动证据，比较同条件下的卡片正文和无障碍快照，并验证实际模型收发与关联消息。

## 验证边界

- 两个独立浏览器上下文使用两个本机 HTTP 宿主、两份设备目录和一套进程内 `createCloud` 内存服务。未接公网或真实账号，未支付费用。账号归属以临时登录身份和服务端分配的编号核对，未验证法定实名。
- 界面操作以 Playwright 为准，`steps[].body` 是页面文本，截图保留实际可见区域。`steps[].host` 来自最近一次会话投影。`actions` 未记录轮询、已读等高频请求，`cloud` 只记选定动作，均由界面流程触发。没有用单独调用业务接口替代点击。
- 代答回执保存传输标识、收发时刻、请求和答复 SHA-256。没有录制登录凭据、恢复材料或设备密钥。这里未测远程部署、桌面壳、真实模型能力、付款代发、撤销后重复授权或长期授权。
