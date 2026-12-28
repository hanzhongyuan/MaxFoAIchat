# 在产品聊天窗口中由本次 Codex 会话代答

在项目根目录用 Node.js 24.15 或更高的 24.x 版本运行。需已有依赖和已构建的 `dist/index.html`。两个入口任选其一，每次启动都会创建新的账号和目录。**只输入合成测试材料**，请求正文、历史、所选文本附件和答复会保留在本机。

## 自由聊天

~~~powershell
node scripts/scenarios/live-desk/serve.ts
~~~

1. 保持进程运行。用浏览器打开终端给出的 `http://127.0.0.1:随机端口`，使用终端显示的临时账号和密码登录，打开「小满」。
2. 把终端中的本次会话目录交给代答人，按下文约定收发。直接在聊天窗口提问，可选一份合成的 UTF-8 CSV、TXT 或 Markdown 文本附件。单份不超过 32 KiB。
3. 每次答复后可继续对话。结束时在该终端按 Ctrl+C，关闭宿主并释放临时账号目录。只关闭网页不会关闭宿主。

## 自动操作浏览器，人工或 Codex 逐轮作答

~~~powershell
node scripts/scenarios/live-desk/browser.mjs
~~~

需要本机 Chrome、Edge 或 Playwright 可用的 Chromium。也可用 `MAXFO_TEST_BROWSER` 指定浏览器可执行文件。脚本用新浏览器上下文登录并在界面创建「小满」，分两轮发送同名不同版本的合成 CSV，等待代答，刷新后核对聊天和工作记录。它不会自动填写模型答案。进程结束后可在原目录复核。

~~~powershell
node scripts/scenarios/live-desk/browser.mjs --verify 'artifacts/live-desk/run-替换为本次后缀'
~~~

## 交给代答人

> 只读指定目录 `requests` 中的模型请求，从 `01.json` 开始。依照实际的 `messages` 和 `tools` 独立作答。把一份 UTF-8 JSON 一次性写到 `answers` 下的同名文件。需要调用工具时提交 `calls`，每项给出当前已提供的工具名和参数对象。收到下一份请求后再核对工具回执。最终文本放在 `answer`。每份文件只选一种形式。不要预写下一轮、修改旧文件、读取评分脚本或其他轮次的测试材料。

以下为两种格式的占位示意。

~~~json
{"calls":[{"name":"工具名","args":{"参数":"值"}}]}
~~~

~~~json
{"answer":"给用户的最终正文"}
~~~

如果用户要求输出 JSON，把该 JSON 编码成字符串放到 `answer`。建议用 PowerShell 7 写入，避免文件带 UTF-8 BOM。

~~~powershell
$dir = '替换为本次会话目录'
$reply = @{ answer = '替换为本轮正文' }
$reply | ConvertTo-Json -Depth 30 -Compress | Set-Content -LiteralPath (Join-Path $dir 'answers/01.json') -Encoding utf8NoBOM
~~~

编号按模型请求递增。同一条用户消息可能连续产生多份请求，多次工具往返共用产品的 30 分钟生成预算。代答人需在本次测试期间主动读写文件，启动命令不会连接 Codex 服务。若取消或出错，请检查终端、聊天状态和最后一份请求。没有对应回执时，不能将该轮计为成功。

## 隔离与复核

只有本次独立进程注入 `Installation.modelPort`。浏览器通过产品的回环 HTTP 宿主调用 `/api`。产品负责组装上下文、核对附件版本、加载和执行工具、处理回执及投递回复。模型地址仅用作进程内标识，文件桥没有外部 API 或付费转发路径。测试窗口禁用模型改配、外部连接器和协作授权。协作服务使用内存数据库，账号与附件放在 `artifacts/live-desk/private-*`，正常关闭时清理。强制结束进程可能留下临时目录。

每次的 `artifacts/live-desk/run-*` 保留以下文件。

| 位置 | 内容 |
| --- | --- |
| `requests/NN.json` | 产品实际提交的模型请求体，含消息和工具定义 |
| `answers/NN.json` | 代答人写入的原始 JSON |
| `captured/NN.json` | 传输编号、时间、请求和答复原文件的 SHA-256，以及交回产品的响应 |
| `scenario.json`、`browser.json`、`score.json` | 浏览器演练专用，记录测试材料、界面观察和评分 |
| `turn-1.png`、`turn-2.png`、`activity.png` | 两轮聊天与工作记录的界面截图 |

工具是否执行成功要看后续请求中 `role=tool`、`tool_call_id` 对应的结果。最终回复是否送达要看聊天记录。带 `SMOKE-ONLY.txt` 的目录仅用于脚本联调，不计入独立代答。归档可复核本机传输，无法单凭这些文件鉴定代答人的身份、模型版本或后台服务性能。同一操作系统用户仍可读取本地文件，严格盲测时由主持人逐轮转交单份请求。
