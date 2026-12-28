# 群记忆的双浏览器实测

[实测记录](../../../artifacts/memory-browser-live/RESULTS.md)包含一次完整运行和一次浏览器已超时、后台仍生成候选的记录。两份归档可直接只读复核。

~~~powershell
node scripts/scenarios/memory-browser-live/verify.mjs run-trX0JA
node scripts/scenarios/memory-browser-live/verify.mjs run-ulcEzS --timeout
~~~

使用内存协作服务、两份独立安装目录和两个无头浏览器上下文。脚本先用真实 Session 注册虚构账号、加好友、创建助手与项目群并配置本机端口。准备后关闭初始会话，两个账号在各自页面登录。消息、提炼、提议、确认、拒绝、历史、编辑、派工和验收均经可见的界面控件。每次由 Vite 编译到新建的临时目录，项目共享 dist 不参与。退出时移除两份临时安装和独立构建。

## 运行

使用项目现有依赖、Node.js 24.15 以上的 24.x 和已安装的 Chrome 或 Edge，也可指定 MAXFO_TEST_BROWSER。需要浏览器访问本机 127.0.0.1。脚本禁止跨站请求和网络模型，不提供外发或文件交付操作。使用内置词表。先验证无需答题的混合消息步骤，再启动完整试验。

~~~powershell
node scripts/scenarios/memory-browser-live/run.mjs --smoke
node scripts/scenarios/memory-browser-live/run.mjs
~~~

每次新建 artifacts/memory-browser-live/run-XXXXXX。启动完整试验前分别安排两名答者供 extract 和 check 使用。只看自己目录 requests 下按时间新增的文件。第三名答者在 judge 目录负责冲突分类和任务。按每个请求的 input.messages 独立作答，在同岗位 answers 下新建顶层 reply 指定的文件。提炼、复核、分类为不带围栏的 JSON 原文，派工为纯文本。每次只写一次 UTF-8 无 BOM，不预置答案，不覆盖旧文件。单个模型请求的限时为 180 秒。浏览器对同一次提炼中的所有请求合计只等 180 秒。岗位中出现 DONE 后停止。

~~~powershell
node scripts/scenarios/memory-browser-live/verify.mjs run-XXXXXX --save
node scripts/scenarios/memory-browser-live/verify.mjs run-XXXXXX
~~~

把 run-XXXXXX 换成本轮目录名。首条首次生成 summary.json，第二条只读复核。验证器核对方案、请求传输编号、原答复与实际接收的字节、截图摘要、宿主操作及两端观察。截图由步骤名加 .png 定位，evidence.json 的 steps 保存当时可见文字、按钮和脱敏状态，actions 记录选定操作的请求参数与结果。模型请求中的群记忆与宿主提交正文分开核验。通过界面填写旧任务修订稿时会标明 manual，自动提炼失败后的手工提议同样单列。

这项测试仅覆盖合成材料及本机测试端口。答者可查看同一文件系统，分工靠上下文与操作约定，不能据此推断在线模型质量或不同账号的普遍隔离程度。
