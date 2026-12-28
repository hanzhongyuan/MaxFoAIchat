# Windows 桌面版

目标环境为 Windows x64。开发和构建使用官方 Node.js 24.15.0 及以上的 24.x 正式版和根目录的 npm 锁文件。安装包和解压版都包含 Electron 界面和独立的 Node.js 宿主运行时，使用者无需另装 Node.js。

当前 Electron 自带的加密库在执行注册时会返回 `ERR_CRYPTO_ARGON2_NOT_SUPPORTED`。账号注册和登录继续使用原有 Argon2 算法。开发模式从 npm 获取启动它的 Node.js 绝对路径，请使用下方 npm 命令启动。打包版只启动 `resources/app/runtime/node.exe`，每次启动前按同目录的 `node.sha256` 核对内容。缺失、损坏或路径被重定向时请重新获取完整安装包。

Windows 的受信 RPC 工作进程由 [MaxFoWorker.exe](../worker/Worker.cs) 用 Job Object 管理。安装版和便携版从同一 `runtime` 目录读取管理程序和 `MaxFoWorker.sha256`，每次启动工作进程前核对程序摘要。缺件或摘要不匹配会拒绝启动工作进程，不会转用开发缓存或直接运行插件。Job Object 管理进程生命周期，受限来源插件仍保持禁用。

## 本地运行

在仓库根目录打开 PowerShell。

~~~powershell
npm.cmd ci
npm.cmd run desktop
~~~

开发环境第一次运行 Windows 工作进程时，[构建脚本](../worker/build.mjs) 使用本机 .NET Framework 4.x 的 x64 C# 编译器生成程序，按源码版本缓存于 `.cache/worker/`。桌面打包时在独立临时目录重新编译，不复制开发缓存和测试探针。安装版、便携版都无需在运行时编译。

首次运行进入注册与登录页。默认使用本机协作服务。连接自建协作服务时，在启动前设置 MAXFO_CLOUD_URL 为该服务的 HTTPS 根地址。本机联调也支持回环地址的 HTTP。切换服务器会使用另一套设备身份、本地密钥和缓存。地址里的账号、密码、查询串和片段均不接受。

关窗会收到托盘，首次收起会先提示。托盘可以打开协作台、查看待办或退出。退出前窗口先提交草稿，宿主再收尾。未确认存盘时可返回窗口。本机服务持续无响应时，桌面会中止失联的服务实例并提示重新核对工作。网络中断和系统强制关机仍需重启后核对进度。

开启消息通知后，托盘只展示未读和待办的合计数量。锁定历史、关闭通知或切换账号时会清除提示。可选的本机词向量表通过 MAXFO_VECTORS_FILE 指向受信本地文件，文件路径不会通过桌面桥提供给网页。

安装版与解压版共用 %LOCALAPPDATA%\MaxFoAIchat，开发模式使用 %LOCALAPPDATA%\MaxFoAIchat-dev。默认本机数据在 data 目录，远程实例在 service- 开头的独立目录。设备密钥由 Electron safeStorage 保护。不要单独删除 desktop.vault。复制目录到另一台设备无法替代账号和历史恢复步骤。

## 模型、工具和技能

云端桌面版记住服务器地址。服务端[启用发信](../cloud/MAINTENANCE.md)后，注册时需验证邮箱，可选邮箱登录或通过邮箱重置密码。已有账号在已解锁的可信设备上打开「设置 → 账号与设备 → 绑定邮箱」。绑定后，新设备先通过邮箱验证。未启用发信时仍可按页面提示保存账号恢复资料。

请在可信设备的「账号与设备」中单独保管历史恢复密钥。换机后可由已解锁的设备核验新设备，或输入历史恢复密钥。邮箱验证不能解密历史。首次在本机登录该账号时须保存模型配置才能进入工作区。退出后重登沿用本机已保存的配置，其他账号和设备单独设置。

### 选择模型

- **本机 Codex** 使用已登录的 Windows 官方 Codex。支持从 Microsoft Store 应用或带有可核对发布者签名的 `codex.exe` 发现本机程序。保存时只检查是否已登录。模型名留空采用 Codex 默认模型，也可指定具体名称。对话由 Codex 服务处理，可能计入其额度。机器上安装 Codex 并不表示可以离线推理。[非交互模式说明](https://learn.chatgpt.com/docs/non-interactive-mode)
- **使用 API** 填写兼容 Chat Completions 的 HTTPS 根地址（例如 `https://api.openai.com/v1`）、API Key 和模型名称。无密钥接口只接受本机回环地址。密钥加密保存在本机，绑定账号、设备与接口根地址。更换服务时需要重新输入。保存只验证配置和本机存储，第一次请求才验证服务可用性和额度。
- 在「设置 → 模型」添加、编辑、删除模型连接。在「设置 → 岗位」为日常对话选模型，其他岗位按需启用并分别选择模型与推理强度。群内起草分工、在线技能整理和文字样例试跑需要启用「任务规划」。模型不可用时由你手动选择。
- 点「＋ → 创建智能体 → 从零创建」填写名称、岗位和工作指令。也可选择「使用模板」阅读原文或编辑副本。「设置 → 智能体」列出个人智能体和模板库。只有沿用原模板指令的智能体才会提示手动更新。自定义工作指令和个人模型只在本机的本人私聊生效。详见[岗位说明与示例](../../docs/agent-templates.md)。

### 试用工具

在「设置 → 工具目录 → 精选工具」打开卡片。可替换示例，计算并复制结果。这些手动试算只处理本次输入，不上传、修改原文件或调用模型。

| 用途 | 本机处理 |
| --- | --- |
| 表格 | 汇总 CSV 和制表符数据，转为 Markdown 表格 |
| 数值与日期 | 支持括号和百分比的计算器，日期和工作日差（仅扣周末） |
| 文本 | 按行读取、上下文查找、版本对比、替换预览、字数统计 |
| 结构化数据 | 用 JSON Pointer 读取指定字段 |

智能体在普通授权对话中只常驻工具查找入口，按需查找并加载定义。本机 Codex 在普通对话中提出工具调用，由客户端执行已获授权的操作。若安装的 Codex 版本支持单独搜索记录，可在「Codex 联网查询」手动查询公开信息。此功能处于试验阶段，仅发送当次问题，要求返回可核查的搜索记录与来源。无法确认时页面显示失败，模型猜测的网址不算搜索回执。

「在线 MCP 目录」只有点击查询或按回车后才向 [MCP Registry](https://registry.modelcontextprotocol.io/) 发送该框中的关键词。目录提供服务简介与来源。桌面当前支持手动连接已启动的无密钥本机只读 HTTP 服务，授权给指定的本人智能体。详见 [MCP 接入](../../src/harness/mcp/README.md)。查找服务不会自动安装或启动第三方程序。

### 找到并使用技能

1. 创建自己的业务智能体，在「设置 → 技能库」输入关键词并提交。先找已有技能和本机精选，未命中时联网查目录。也可直接选「精选」或「联网查找」。
2. 公开目录来自 [OpenAI 精选](https://github.com/openai/skills/tree/main/skills/.curated)、[Anthropic](https://github.com/anthropics/skills/tree/main/skills) 和 [GitHub Copilot 社区](https://github.com/github/awesome-copilot/tree/main/skills)。搜索词留在本机。目录按来源独立缓存 8 分钟。请求失败时可沿用一小时内的会话索引。断网或被限流时，还可回读本机上次成功获取的目录名称和版本，可能已过期。缓存不含查询内容、正文或访问凭据。点击「查看说明」才按所选版本读取 `SKILL.md`，核对文件内容并显示依赖和许可线索。详情仍需联网，公共接口可能限流。
3. 本机精选附带样例。在线条目需要核对原文、依赖和使用许可。可以手动编写步骤和样例，或点击「用规划模型整理草稿」把选中的公开说明交给已授权的规划模型。整理只提取纯文本能完成的部分，不运行第三方脚本。超出长度上限时先手动精简。
4. 核对智能体、范围、步骤和样例，保存为草稿。通过试跑后才能作为已启用技能使用。参考来源和原版本信息另存在本机，不拼进执行步骤。向自己的智能体询问技能时，它可经 `find_tool` 加载 `maxfo.featured` 的 `find_skill`，本机精选无匹配时可取回公开目录候选。公开条目不会自行取得执行权限。

## 验证

~~~powershell
$env:MAXFO_TEST_ELECTRON = '1'
npm.cmd run build
node --test tests/desktop.test.ts tests/desktop-cloud.test.ts tests/desktop-package.test.ts tests/desktop-bundle.test.ts tests/desktop-session.test.ts
npm.cmd run desktop:verify
node ops/desktop/verify-window.mjs
node ops/desktop/package.mjs --check
~~~

- 单元和集成测试使用临时目录、测试密钥与离线 TUF 仓库。Windows 存在 .NET Framework 编译器时还会编译测试安装包并检查缺件、错误摘要和完整包。
- desktop:verify 用构建进程的 Node.js 启动正式宿主，验证心跳、匿名请求被拒、页面资源、窗口会话和受控退出。在独立临时目录中注册测试账号、注销、检查错误密码被拒，再用原密码登录核对账号。需要允许 127.0.0.1 回环通信。
- verify-window 用临时配置打开隐藏的离屏渲染窗口。它核对登录表单、隔离、preload、同源请求与退出前应答，全程不使用真实账号，不创建托盘图标。此检查不能代替实机安装、开机启动、系统密钥恢复和断电演练。
- `package.mjs --check` 在仓库外的临时目录组装发布文件，用包内 Node.js 和正式启动代码运行测试工作进程，核对管理进程、父子关系、运行时路径、管道收发、派生权限和正常回收，再复跑上述注册与登录检查。安装器的 `--verify` 检查嵌入 ZIP 的摘要、可读性、必要文件与管理程序摘要。脚本还会逐项核对发行清单，不安装应用，不保留发行包。
- 需要连同便携版做完整验收时，将最后一条命令改为 `node ops/desktop/package.mjs --check-bundle`。该命令包含 `--check` 的全部步骤，还会从临时 ZIP 在含中文和空格的路径解包，验证工作进程及离屏注册、冷启动登录和退出，结束后清理临时文件。
- 已有受信任的本地构建时，可运行 `node ops/desktop/verify-bundle.mjs "<构建目录或便携 ZIP 路径>"` 单独复验便携版。需保留同目录的清单和校验文件。旧版 ZIP 如果缺少管理程序，将无法通过新版校验。

## 离线准备 Node.js 运行时

仓库已包含 [Node.js v24.19.0 官方发布页](https://nodejs.org/en/blog/release/v24.19.0)中 Windows x64 程序的 SHA-256 和[该版本的完整许可证](https://github.com/nodejs/node/blob/v24.19.0/LICENSE)。使用此版本时可直接离线打包。脚本只复制正在运行构建脚本的 node.exe，分别核对程序和许可的 SHA-256。完整许可在安装目录的 `resources/app/runtime/LICENSE`。`release-manifest.json` 逐项记录 `node.exe`、`LICENSE`、`node.sha256`、`MaxFoWorker.exe` 和 `MaxFoWorker.sha256` 的 SHA-256。两个校验文件各含对应程序摘要的 64 个小写十六进制字符和一个 LF。

升级构建用的 Node.js 时，先核对新版官方发行资料。构建时不自动下载或替换运行时，也不跨版本借用许可。

1. 用 `node -v` 确认完整版本号，含开头的 v。在 `ops/desktop/node/` 下建立同名目录。
2. 从 nodejs.org 对应版本的发布页或经核验的 SHASUMS256.txt 中取得 `win-x64/node.exe` 的 SHA-256。注意 MSI 和 ZIP 有各自的摘要。
3. 将 nodejs/node 仓库对应标签的完整 LICENSE 原样保存为该目录的 LICENSE.txt，保留原始换行及第三方声明。用 `Get-FileHash -LiteralPath .\LICENSE.txt -Algorithm SHA256` 取得许可摘要。
4. 按 `node/v24.19.0/checksums.json` 的格式写入版本、程序和许可的两个小写摘要。复核来源后重新执行上述测试。缺件或不匹配时构建会停止。

## 构建、安装和移除

~~~powershell
npm.cmd run desktop:package
~~~

上面的命令构建默认单机版。需要让所有用户双击应用后直接连接指定服务器时，可按下面的方式构建云端版。请换成自己的 HTTPS 根地址，允许显式指定端口。

~~~powershell
npm.cmd run desktop:package -- --cloud-url=https://chat.example.com
~~~

云端版将服务地址写入程序和发行清单。地址不含账号、密钥、路径或查询参数，优先于运行环境中的 MAXFO_CLOUD_URL。双击 MaxFoAIchat.exe 后直接进入小登录窗，登录后展开主窗，退出账号回到登录窗。首次从旧版本迁移时先从托盘退出旧程序。此前通过环境变量连接同一地址的用户继续使用原设备身份和缓存。新版按服务分开窗口与托盘，同一服务再次启动会唤回原窗口。

打包过程把应用图标嵌进 EXE。云端版安装程序使用独立的程序目录与带域名的开始菜单入口。若提供可信更新，请为不同服务准备各自的更新仓库。云端便携包离屏验收检查固定地址、小窗、注册入口和找回密码入口，避免向正式服务提交测试账号。应用内的注册、登录和注销测试使用隔离的本机服务。

脚本使用 Windows 自带的 .NET Framework 4.x C# 编译器，要求 SystemRoot 下存在 Microsoft.NET\Framework64\v4.0.30319\csc.exe。构建发生在独立临时目录，核对打包后的真实宿主后，才生成 release 下的独立版本目录。其中包含单用户安装器、可解压 ZIP、记录运行时版本和已打包应用文件摘要的 release-manifest.json 及 SHA256SUMS.txt。默认是**未做发布者代码签名的本地测试构建**，不能据同一目录里的摘要确认发布者身份。发布前须另外完成组织要求的代码签名、发布验证与应用验收。

若用安装器，手动打开名称以 -Setup.exe 结束的文件，核对目标位置并确认。单机版安装位置为 %LOCALAPPDATA%\Programs\MaxFoAIchat\current。云端版在 Programs 下使用 MaxFoAIchat.Cloud. 开头、带服务标识的单独目录。安装器不请求管理员权限，不联网，不自动运行应用。安装后从开始菜单打开 MaxFoAIchat。若用 ZIP，解压到单独目录后运行 MaxFoAIchat.exe。请勿混合覆盖两个版本的目录。

使用安装器前可在发布目录中验证安装包。PowerShell 会等待校验模式返回，退出码 0 表示校验通过。

~~~powershell
$installer = (Get-ChildItem -File -Filter '*-Setup.exe' | Select-Object -First 1).FullName
Get-FileHash -LiteralPath $installer -Algorithm SHA256
$process = Start-Process -FilePath $installer -ArgumentList '--verify' -WindowStyle Hidden -Wait -PassThru
$process.ExitCode
~~~

升级前核对在途任务、独立备份必要数据并从托盘退出。旧版的安装记录格式保持兼容，升级无需手工补文件。新版先完整解包到同一安装目录下的 incoming 子目录，核对工作进程管理程序、摘要和启动代码等必要文件后再切换。缺件或程序摘要不符时保留当前版本。切换失败会尝试还原旧程序目录。旧版保存在 previous 开头的目录内。不要用旧目录覆盖数据。断电中断切换时，请用同版或更新安装包重新核对并修复。未知格式、损坏的版本记录或较旧程序会阻止直接打开已有资料。

卸载前先关闭开机启动，从托盘退出。将上面确认过的安装器路径保存在 $installer 后，运行下方命令并在确认窗口核对。程序只移除安装记录中校验通过的文件和对应快捷方式。发现文件已改变时停止，用户资料和工作区保留。解压版没有安装记录。

~~~powershell
& $installer --uninstall
~~~

## 可选的可信更新服务

默认构建没有发布根，程序不会静默访问更新服务。发布维护者可以在构建环境中同时提供 MAXFO_TUF_REPOSITORY 和 MAXFO_TUF_ROOT。前者是 HTTPS 根地址，后者是本机公开、已签名的 TUF root.json 路径。请在发布前独立核实根的来源。构建只复制受信根和仓库地址，不接受私钥。

仓库提供 metadata/、targets/。受信目标名为 MaxFoAIchat-win-x64-Setup.exe。签名元数据须含 SHA-256、长度和下列 custom 字段，其中 version 与生成安装包的三段式正式版本保持一致。

~~~json
{ "version": "0.2.0", "platform": "win32-x64", "format": 1 }
~~~

配置正确时，打包版每次启动检查一次，托盘也可以主动检查。安装包的下载要用户确认。客户端下载前用 tuf-js 刷新并核对同一目标，下载后核验长度和摘要，只保存到未占用的新文件。用户自行选定退出与安装时间。当前格式 1 不执行跨格式自动迁移，跨格式升级须另行验证。
