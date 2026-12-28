# 新版实钟复测

[冻结场景与判据](scenarios.mjs) · [实钟演练](run.mjs) · [证据复核](verify.mjs)

本次复测独立于原轮次。新建两个临时安装，通过真实 Session 注册合成账号、加好友、配置无密钥模型端口、创建校对智能体和六个项目群。浏览器用两个独立上下文登录、发言、引用、指派和重试。宿主与协作服务使用内嵌服务和专用 SQLite，浏览器仅可用本机回环地址。Vite 直接使用项目配置输出到临时构建目录，运行结束后清理，不读写共享 dist。没有改动宿主、浏览器或系统时间。

在项目根目录使用 Node.js 24 和现有依赖。需要允许浏览器访问 127.0.0.1、已安装的 Chrome、Edge 或 Chromium。

```powershell
node scripts/scenarios/admin-journey/recheck/run.mjs
```

演练约需四至五分钟，另外加上代答时间。第一条匹配展签识别码的真实模型请求在 `failure` 下留档，由故障注入返回空字符串。后续实际请求在 `live/requests`。收到请求后，依据该份正文和工具要求在 `live/answers` 新建同名 UTF-8 无 BOM 文件，格式为 `{"answer":"答复正文"}`。仅处理当前请求，禁止预填。题面为无需工具的编号摘录。桥只接受文本。传输回执在各自的 `captured` 目录。软件自行创建任务、发送公告和保存候选。

只读复核本次归档可执行下列命令。

```powershell
node scripts/scenarios/admin-journey/recheck/verify.mjs artifacts/admin-journey/integrated-4NjkIp
node scripts/scenarios/admin-journey/recheck/compare-gap.mjs
```

`scenario.json` 留存冻结判据和输入摘要。`build.json` 记录此次隔离构建产物的 SHA-256。`trace.json` 留存浏览器实际提交的发言、重试动作、轮询和快照摘要。发送后、到期前、到期后和重复观察分别为 `sent`、`before`、`due`、`repeat`。每份 JSON 的 `views` 为两端实际收到的产品响应及界面正文，`diagnostic` 仅通过只读连接查看群主临时库的关联记录。不同账号的首屏可能处于同步途中，复核使用三分钟前、到期后和重复观察的同一消息编号及界面文字。

复核通过仅表示证据一致并满足所列对照条件。普通成员未入队、明确作答后仍被催问这两种行为单独列在 `observations`，若为真表示仍有缺口。以新版本重跑时应保留本次目录，使用新生成的目录复核。

本次 `integrated-viITtX` 在等待第一份现场代答期间中断，实际等待约十分钟后自动清理，未补填答复。第二条命令只比较中断轮和新轮共有的观察点、隔离构建、资料及进程时间，保留中断轮自身的 24 份快照，不合并计时或把未收到的答复记作成功。实际请求与重试结果只取 `integrated-4NjkIp`。

单独核对多人群任务暂停提示时，从仓库根目录运行 `node scripts/scenarios/admin-journey/recheck/notice.mjs`。脚本通过公开会话接口在内嵌服务中创建两个临时用户和一个智能体，收到模型请求后注入空正文，检查任务是否失败、双方公告是否一致，以及公告是否包含任务号和“待群主处理”。全程无需浏览器。运行成功后，终端会显示新建的证据目录，打开该目录下的 `trace.json` 可以核对双方视图。
