# 经验、修订和技能库的实际会话演练

在仓库根目录使用 Node.js 24.15 以上的 24.x 版本、已安装的依赖、当前构建的 dist 和本机 Chrome 或 Edge。先用 npm run build 更新前端。用 node scripts/scenarios/experience-live/run.mjs 启动。浏览器必须能访问本机回环地址。

脚本在 artifacts/experience-live 下创建独立的 run-* 证据目录和 private-* 临时目录。只使用脚本内的合成数据。它通过真实 Session 注册临时账号和配置无密钥本地模型，再由 Playwright 操作登录、新建智能体、新建项目群、指派、验收、修订和重新登录。窗口只开放这条路径所需的操作。模型通道沿用 live-desk 的文件协议，改为独立输出目录。请求不会转发到模型服务。试跑和答题所需的文本统计由软件自行执行。正常退出会清理账号、会话和临时数据库。

## 逐份代答

只向答者转交当前 requests/NN.json。先读取 messages 和 tools，再在 answers 下新建同名 UTF-8 JSON。用下面两种格式之一作答，工具调用后需阅读下一份真正的产品回执。

~~~json
{"calls":[{"name":"工具名","args":{"参数名":"参数值"}}]}
~~~

~~~json
{"answer":"最终正文"}
~~~

编号跨任务递增。第一项和第二项由两名答者分别处理，答完当前任务即停，不预读、不预写，不把评分说明交给答者。每个任务都要根据实际请求和本机工具回执作答。不得写入文件、外发、配置连接器或调用付费服务。

第三项和第四项专门演练错误处理，不能计为独立答题。主持人在看到实际工具回执后代答第三项，保留真实数值但漏掉原定的「【本机统计】」标签。第四项保留标签，故意将回执中的字符数多写 1，其他数值不变。脚本在第三、四项勾选「原做法有误」，通过界面提交修订稿并验收。第三项修正之后，脚本还在已验收的第二项上增加排版要求，去掉句号，不勾选原做法有误。

## 核验范围

用 node scripts/scenarios/experience-live/verify.mjs artifacts/experience-live/run-本轮后缀 复核。它核对模型请求、答复、实际工具回执、候选稿、经验提示、修订勾选、验收记录、技能试跑、重登后的状态及界面截图摘要。目录里标有 SMOKE-ONLY.txt 的调试过程不计分。

- requests、answers、captured 保存模型请求、代答与传输记录。browser.json 保存浏览器实际提交的部分操作、截图及阶段快照的摘要。
- 分阶段 JSON 的 screen 是界面文字。lessons 来自临时账号 SQLite 的只读连接，使用产品的 ExperienceManager 聚合。acceptedCases 对同一批证据排除仅程序自评的来源。这些诊断数据不会通过普通用户界面直接呈现。
- 复核验证本地留档的一致性，无法仅凭这些文件鉴别答者身份、排除协同篡改、衡量商用模型质量或证明其他类型任务均可生成技能。脚本不改产品、不依赖外网、不读个人账号。

## 独立追查错误

使用 node scripts/scenarios/experience-live/run.mjs --trace-only 新开临时账号，仅执行第四项。编号从 01 开始。主持人读取产品的本机统计回执，再故意多报 1 个字符。群主在界面中勾选原做法有误，改成正确值并验收。重新登录后，脚本展开「修订前后对照」，检查「工作动态」和「工作记录」。

核验证据和检验产品行为分开运行。先核验证据，再用 --require-failure 检验错数是否计为失败。初测的两份完整留档在第二条命令都返回 1，表明此项要求未满足。

~~~powershell
node scripts/scenarios/experience-live/verify.mjs artifacts/experience-live/run-gxjdhh
node scripts/scenarios/experience-live/verify.mjs artifacts/experience-live/run-gxjdhh --require-failure
node scripts/scenarios/experience-live/verify.mjs artifacts/experience-live/run-p2Vdhf
node scripts/scenarios/experience-live/verify.mjs artifacts/experience-live/run-p2Vdhf --require-failure
~~~

初测完整驱动的原始文字与摘要保存在 run-gxjdhh/driver.source.txt 和 scenario.json。后续驱动新增了独立复核模式、展开对照和查看工作动态，保留原流程。每次启动都会复制当时构建的 dist 到本轮临时目录，避免并发更新前端分块。成功录制后无须保留浏览器环境即可核对留档。若要再次实际派工，仍需为新请求逐份代答。

## 文具标签复测

用 node scripts/scenarios/experience-live/run.mjs --stationery 测试带转述错误归因的版本。该模式读取项目 Vite 配置，按本轮账号独立构建，在临时目录写入前端及缓存。它不读取或改写共享 dist。保留的 scenario.json 和 ui-hashes.json 可确认本轮代码摘要和前端资源摘要。

前两项由独立答者处理。用户验收并核对生成技能后，B 只去掉末尾句号，作为排版需求变更。C、D 在收到真实统计回执后均由主持人故意多报一个字符，C 提交正确数字并去掉句号，不勾选纠错，用于检验仅按需求变化登记的行为。D 提交正确数字并勾选纠错。D 的错稿刻意与 A 的正确稿同文，复核两份交付是否仍彼此独立。

复核时使用 node scripts/scenarios/experience-live/verify.mjs artifacts/experience-live/run-本轮后缀 --require-failure。检查器核对每个真实统计回执对应的工具操作、运行记录与模型收到的工具消息，分开汇总四次业务计数和三次技能试跑。两份标记为故意错报的稿件不会计入独立答题表现。首测两份证据仍可用同一检查器核验。
