# 手动换模与项目续写

在仓库根目录使用 Node.js 24、已安装的依赖、本机 Chrome 或 Edge 和现有的 dist。脚本复制界面至临时目录，经浏览器注册独立账号，配置本机模型和日常对话岗位，创建有前置依赖的三项计划。每轮独立运行内嵌协作服务、Session 和回环 HTTP 模型端点。浏览器与模型请求只允许访问本轮回环端口。结束时删除临时账号、工作区、数据库和界面副本。

## 运行

联调使用独立的纸鸢数据与预设回包。

~~~powershell
node scripts/scenarios/model-switch-live/run.mjs smoke
~~~

正式运行显示本轮的 artifacts/model-switch-live/live-* 目录。仅在各请求实际出现后，将当前 requests/NN.json 交给对应答者。答者按文件中的 messages 独立应答，在 answers 下新建同名 UTF-8 JSON 文件，形如 `{"answer":"正文"}`。答者不看脚本、评分条件和对方的文件。A 负责 01 和 07，B 负责 06 和 10。脚本受理模型请求后才会读取答复文件，答案不允许预填。答者身份不能仅凭本地文件证明。

~~~powershell
node scripts/scenarios/model-switch-live/run.mjs live
~~~

已完成的正式轮次可用另一个新临时账号重放。把下面命令中的目录替换为对应轮次。复核本身只读取留档，不需要浏览器。

~~~powershell
node scripts/scenarios/model-switch-live/verify.mjs artifacts/model-switch-live/live-b9v6In
node scripts/scenarios/model-switch-live/run.mjs replay artifacts/model-switch-live/live-b9v6In
node scripts/scenarios/model-switch-live/verify.mjs artifacts/model-switch-live/replay-AdSsJy
~~~

## 传输与判据

| 请求 | 服务行为 | 检查点 |
| --- | --- | --- |
| 01 | 接收 A 的首日登记 | 后两项等待，验收后第二项才开始 |
| 02、03 | 本机模拟模型缺失 404、指定推理强度不支持 400 | 任务需处理，保存选择后仍等待点击重试 |
| 04、05 | 模拟一段错误草稿达到输出上限，随后输出另一错误片段，在没有完成标记时结束流 | 用户明确选服务默认后才省略强度，断流后不提交残稿 |
| 06、07 | 仅发送 B 回答的前两句并报告达到长度上限。A 读取实际续写请求，本机服务在 A 的回答前故意加入上一句 | 请求保留已验收的首日数据及本轮断点。前三次失败的内容不进入新请求。终稿与独立完整回答一致，重叠句仅出现一次 |
| 08、09 | 模拟长度截断后仅重复原文 | 回到日常对话岗位，停止无进展的续写，不产生候选 |
| 10 | 用户点击重试，接收 B 的新答复 | 用第二项已验收的材料累计，三项均为 v1。退出并重新登录后验证任务和全局配置 |

trial.json 记录模式与界面资源、主要代码文件的摘要。requests 保存实际请求，answers 保存代答原件，captured 保存每次服务处理的内容及摘要。browser.json 保存操作、状态变化、界面文字和截图摘要，不包含登录回包。复核会核对任务依赖、动作次序、每次暂停编号、模型、强度、输入材料、断点、答复、最终候选、重登结果及截图。重放额外检查任务和传输编号已更新，全部请求正文和回包一致。

测试材料均为合成数据。故障与重叠内容由本机服务模拟，无法据此推断商业模型的可用性、输出准确率或故障发生概率。重放不计作新增独立代答。未执行正式交付或外发。
