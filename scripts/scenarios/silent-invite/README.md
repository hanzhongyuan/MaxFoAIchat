# 群里缺人时，十分钟后能否继续

这里保留三方协作的独立验证脚本，未接入发版或默认测试。每次运行会在 `artifacts/silent-invite/` 下新建证据目录，并将路径打印到终端。

## 从仓库根目录运行

使用 Node.js 24 和仓库锁定的依赖。每个命令独立创建三个临时安装、账号、SQLite 和内嵌协作服务。注册、好友申请、共享名片和建群均经产品的 Session 接口执行。测试没有真实用户材料和付费服务。退出时会移除临时安装，证据保存在本次命令新建的目录。

~~~powershell
node scripts/scenarios/silent-invite/manager.mjs
node scripts/scenarios/silent-invite/run.mjs
node scripts/scenarios/silent-invite/browser.mjs
~~~

- **manager.mjs** 在仅有外部名片和协作已获五项签字两种条件下，用群消息明确请管理员找人并公开计划。都不点击发布推荐。保存即时、180001 毫秒、610000 毫秒重登后的消息。这个对照要求没有自动入群、派工或模型请求。复核时还会检查管理员的澄清消息。
- **run.mjs** 在同一项目的八个独立小群测试五项齐备、逐项缺权、未单独同意发布、已提出异议。经实际 Session 命令复核重登、重复发布、599999 和 600000 毫秒边界、补权、受托人及付款方可见范围。此命令默认停在加群后。
- **browser.mjs** 在隔离临时目录构建 Vue 界面，使用本机 Chrome 无头浏览器或环境变量 MAXFO_TEST_BROWSER 指向的 Chromium。三方分别使用独立浏览器上下文。只访问本次宿主的回环地址。界面复核在 606000 毫秒读取结果，给宿主的五秒缓存留出余量。付款方在 612000 毫秒单独补权。

只在上述命令进程内替换 Node 的 Date.now，宿主和内嵌服务共享这个时钟。轮询和进程实耗使用真实计时。计时从群内推荐消息送达开始。自然语言对照没有推荐，按发送消息起算。没有等待整整十分钟。

## 在收到实际请求后代答

~~~powershell
node scripts/scenarios/silent-invite/run.mjs --dispatch
node scripts/scenarios/silent-invite/browser.mjs --dispatch
~~~

逐条运行。只有受托人已加入、付款设备另行允许代发、群主同意本次摘录披露并点名派工后，产品才应生成模型请求。两次使用不同英文材料。模型通过本地文件桥处理，不向网络发出模型调用。

终端输出本轮目录和实际请求名后，打开 requests 中的 JSON，阅读 input.messages，按要求将答复正文以 UTF-8 保存到 answers 下的 reply 指定文件。不要预写、复用或覆盖答案。程序会校验请求和代答，核对候选正文后通过产品验收入口接收。脚本验证内容转交和版本一致性，未自动评定英文质量。

## 对照已保存的证据

运行以下命令，粘贴本轮输出路径的最后一级目录名。支持一次输入多个目录名，以空格分隔。普通流程生成 `manager-`、`matrix-` 或 `browser-` 开头的目录。加上 `--dispatch` 后，命令行派工生成 `dispatch-` 目录，浏览器派工仍生成 `browser-` 目录。

~~~powershell
$runs = (Read-Host '输入本轮证据目录名，多个用空格分隔').Trim() -split '\s+'
node scripts/scenarios/silent-invite/verify.mjs @runs
~~~

只读校验会对照脚本、证据快照、每次激活前的五项签字及其身份、自动入群次数、模型请求、答复、回执、验收正文和浏览器截图。校验不涉及外部签名、实际模型身份或真实扣费。更新驱动后原轮次的脚本摘要可能与本地文件不符。
