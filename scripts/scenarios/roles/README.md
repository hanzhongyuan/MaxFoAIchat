# 本次会话代答

在项目根目录用 Node.js 24 运行。一次只启动一题，按终端给出的新目录分配给一名未看过测试或评分的答题人。下一题另起进程和独立上下文。

~~~powershell
node scripts/scenarios/roles/run.ts 1
node scripts/scenarios/roles/run.ts 2
node scripts/scenarios/roles/run.ts 3
~~~

进程在内存中使用协作服务，并在临时目录注册新账号。软件照常构造模型请求、核验工具、投递消息。仅在测试进程内替换模型传输，不监听端口，不请求外部 API，也不使用已设置的 MAXFO_ROLE_MODEL 和 MAXFO_ROLE_ENDPOINT。每条用户消息从发送起最多等待 30 分钟，多次工具往返共用这个预算。

## 答题人只需要以下操作

把终端打印的本题目录和下述说明交给答题人。不要转发测试文件、验收文档、评分、收据、其他题的记录或预期结果。若需严格隔离，由主持人逐轮转交单份请求并原样保存答复。目录分开本身不限制同一用户的文件读取权限。

> 只读本题 requests 下编号连续的 JSON，从 01.json 开始。每份包含软件实际发出的 messages 和 tools。根据请求独立作答，将 UTF-8 JSON 一次性写到 answers 下的同名文件。不要预写后续答复或修改已交的文件。请求工具时写 calls 数组，每项含字符串 name 和对象 args。最终回复写 answer 字符串。若要求 JSON，先把要发送的 JSON 转为字符串放入 answer。每轮二选一。提交后等待下一份请求或主持人的结束通知，同一题由你继续。

两种封装示意，内容仅为占位符。

~~~json
{"calls":[{"name":"工具名","args":{"参数名":"值"}}]}
~~~

~~~json
{"answer":"{\"字段\":\"内容\"}"}
~~~

PowerShell 可以用下面的命令保存多行或包含引号的最终回复。将目录名、轮次和文本替换为本次实际值。

~~~powershell
$dir = '本题目录'
$reply = @{ answer = '{"字段":"内容"}' }
$reply | ConvertTo-Json -Depth 30 -Compress | Set-Content -LiteralPath (Join-Path $dir 'answers/01.json') -Encoding utf8
~~~

## 主持人复核

目录为 artifacts/roles/q题号-随机后缀。requests 和 answers 逐轮保存原始输入输出。receipts 下的同名文件包含传输编号、时间、原始文件 SHA-256 和桥返回给软件的响应，其中有工具调用编号。执行结果以随后请求中的工具消息为准。state.json 保存最后观察到的消息、通知和操作记录。score.json 在原测试断言完成或出错后生成，列出题号、请求数、回执数、是否通过和失败原因。核对进程退出状态，强行终止或缺少评分时视为未完成。收据记录本机传输，无法凭此证明答题人的身份或模型版本。

队列模式只运行选中的一题。原先五项的前两项始终属于程序回归。未设置 MAXFO_ROLE_QUEUE、MAXFO_ROLE_MODEL 时，用下面的命令复跑五项回归与文件桥合成自检。这些结果应与本次会话代答分开报告。

~~~powershell
node --test tests/role-guidance.test.ts scripts/scenarios/roles/bridge.test.ts
~~~
