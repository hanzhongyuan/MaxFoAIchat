# MCP 接入与验证

桌面版在「系统好友 → 工具管理员 → 找工具 / 管理 MCP」和「设置 → MCP 管理」提供同一入口。真人可直接查找服务、指定使用者、安装或维护。业务智能体也可以在本人私聊和本人调度的项目任务中按需申请。受邀协作、隔离对话和离线私密问答不开放这条申请路径。操作示例见[桌面使用说明](../../../ops/desktop/README.md#让工具管理员找工具)。

## 职责与调用顺序

群内分工由应用层负责。AI 管理员默认选择已获准的执行者，执行者按下述流程获取工具。用户也可以为某个群的管理员开启「亲自使用只读工具」。该管理员在本群回答时可按同一流程调用允许的只读工具，不能继承执行者的安装、手动接入、个人材料或其他群的授权。能力选择还会限制工具检索、加载和实际调用，安装与数据授权仍分别核对。

1. 业务智能体通过常驻的 `find_tool` 描述本步需要的能力。工具管理器先查当前调用方已获准发现的工具，返回候选简介，选中后凭 `ref` 加载定义。已知准确服务名和工具名时也可指定 `service` 和 `name`。授权和工具身份在实际调用时重新核对。
2. [工具管理员](../../host/mcp-market/index.ts)按当前岗位模型和工作指令检查适用性。模型根据本步用途、工具说明及参数约束，判断候选能否满足输入、输出、范围与时效。名称相近不代表适用。核验失败时保留原因，不放行未经确认的候选。同一轮凭已通过核验的引用加载无需再次询问模型。
3. 通用查找未找到合适工具时，宿主从精选清单和可用的公开目录检索，交给模型比较。已开启自动在线搜索时，只向 [MCP Registry](https://modelcontextprotocol.io/registry/registry-aggregators) 提交通用关键词。普通目录条目只能查看，未识别的关键词可在「工具目录 → 在线 MCP 目录」手动查询。模型只能推荐已提供的候选或说明缺口，不能提供新的安装指令、地址或授权。
4. 真人主动搜索只展示候选，不启动倒计时。智能体申请会在原会话、任务详情及「申请记录」显示推荐理由、来源、数据权限和处理结果。安装前后均核对任务和执行者。托管服务通过握手和工具清单验证后，才为当前智能体登记可用工具。业务智能体继续原任务，按需加载、调用并核对实际结果。安装验证不代表已经取得业务数据。

模型只负责判断工具是否合适、比较候选并说明理由。权限、安装、停用、计时和重试由程序执行。更新工具管理员的工作指令不会改变用户授权。MCP 桥只负责协议通信和工具适配，模型路由、项目身份和安装规则由桌面宿主提供。

## 精选服务与数据范围

| 服务编号 | 能力与访问范围 |
| --- | --- |
| `world-clock` | 使用本机时间与时区数据，提供 `world_time`。 |
| `unit-converter` | 本机换算表，提供 `convert_unit`。 |
| `date-utils` | 本机计算日期、星期和闰年，提供 `date_add` 与 `calendar_info`。 |
| `open-meteo` | 按城市查询坐标，查询当前及今明两日天气。提供 `city_search`、`weather_forecast`。 |
| `open-meteo-gfs` | 向 Open-Meteo 查询 NOAA GFS 预报，提供 `gfs_forecast`。 |
| `market-index` | 用 `index_week` 读取上交所公开日线。仅支持上证指数、沪深 300 最近五个已收盘交易日和前一个交易日的基准收盘值。 |
| `github-projects` | 用 `search_projects` 以预设公开主题搜索 GitHub。可读取前四个项目的公开 README 摘录。 |
| `exa-web` | 用 `web_search_exa` 向 [Exa](https://exa.ai/mcp) 发送简短公开关键词与固定参数。在一次检索内完成握手、工具清单核对和查询，最多返回五个 HTTPS 出处与摘要。 |
| `microsoft-learn` | 连接 [Microsoft Learn](https://learn.microsoft.com/en-us/training/support/mcp)，只向 `learn.microsoft.com` 发送公开技术关键词和可选的编程语言，搜索官方文档与代码示例。 |
| `context7` | 连接 [Context7](https://github.com/upstash/context7)，只向 `mcp.context7.com` 发送公开库名或库标识及技术关键词，查询开发文档。 |

前八项使用随包提供的适配器，安装验证在本机完成。两种天气服务共用「天气数据授权」，三种调研服务和可验证的本机 Codex 原生网页搜索使用「调研数据授权」。账号级开关默认关闭，项目授权另行核对。只有授权后实际查询时才向 Open-Meteo 发送城市或坐标。免费接口仅限非商业用途，引用数据时请保留返回的来源和署名。[Open-Meteo 使用条款](https://open-meteo.com/en/terms)

后两项安装时联网核对服务。宿主按[受信服务定义](../../host/mcp-market/remotes.ts)固定 HTTPS 地址和只读工具范围，使用免密访问，外部服务可能限流。关闭目录搜索不会停用已安装的远程工具。请在「已安装」单独停用或移除。

## 安装授权

- 默认开启自动在线搜索和 10 分钟后自动安装。计时从申请进入待确认状态开始。可同意、改选并同意，或拒绝。改选后未确认，超时只考虑原推荐。未推荐可自动安装的项目或已关闭超时安装时，等待到期取消。
- 选「本项目一直允许」会覆盖本机该项目及其任务小群。选「本次对话一直允许」只覆盖本机当前的本人智能体私聊。符合条件的待处理和新推荐均可立即安装，无须等待 10 分钟。群信息和私聊设置中的「允许直接安装工具和技能」可以单独撤回。只有运行中的项目可以使用直接安装授权。
- 若每次安装都要确认，须同时关闭当前范围的直接安装和「MCP 管理 → 权限」里的超时安装。重新开启超时安装只影响新申请。拒绝过的候选在同一轮不能通过换词重新申请。断线、任务暂停、执行资格变化或退出时取消失效的申请，重新打开客户端不会追补过期安装。
- 托管服务按账号、设备和获准的本人智能体登记。只有本项目开关同时允许项目执行者及已获只读工具权限的本群管理员按需使用天气及公开调研数据。每次实际查询都核对范围。关闭开关后保留已安装项，后续查询按账号权限核对。私聊的直接安装不开放数据权限，项目开关也不授予文件、目录或付款权限。业务智能体不能共享另一智能体的安装授权。
- 同一任务可以依次查找和安装多个服务。审批等待与执行分别计时，同时等待的时间只算一次。提交审核的证据来自仍有效的工具身份和执行记录。补做可引用同任务、同一执行者的已核实材料，网页链接按终稿实际引用重新核对。
- 本机精选文本技能借用同一申请流程。智能体可用 `find_tool` 的 `query` 提交“安装技能 会议纪要”。宿主优先复用同一智能体、相同使用范围内的已验证版本。新版本保存到技能库，经经验整理模型试跑通过后启用。仅比较、安装和试跑就可能产生模型用量。普通公开技能说明不会触发脚本执行。

## 桌面宿主接口

以下操作通过已登录桌面会话的同源 `POST /api` 发送，使用 `{action,input}`。这些名称由本机宿主处理，不能发到协作服务的 `/api/cloud`。操作账号来自当前会话。

| 操作 | input 示例 | 用途 |
| --- | --- | --- |
| `mcp.market.list` | `{}` | 读取精选清单、当前安装、最近申请与权限开关。 |
| `mcp.market.search` | `{"query":"天气预报","actorId":"agent-id"}` | 按需比较候选，可省略智能体编号。 |
| `mcp.market.install` | `{"id":"world-clock","actorId":"agent-id"}` | 为指定本人智能体安装并验证精选服务。 |
| `mcp.market.change` | `{"id":"world-clock","actorId":"agent-id","action":"refresh"}` | 支持 `refresh`、`disable`、`enable`、`remove`。 |
| `mcp.market.respond` | `{"id":"申请编号","accept":true,"offerId":"world-clock"}` | 处理申请。拒绝时传 `accept:false`。确认时可选 `always:true`。仅批准天气查询时额外传 `weatherAccess:true`。 |
| `mcp.market.scope` | `{"conversationId":"会话编号","allow":false}` | 开启或关闭当前项目或对话直接安装。 |
| `mcp.market.settings` | `{"automatic":true,"onlineSearch":true,"weatherAccess":false}` | 一次保存本机该账号的三个开关。 |

服务和申请编号应从当前列表读取。申请可能经历搜索、等待、验证三个阶段，客户端按宿主返回的状态和截止时间展示。若同意技能安装后收到 `installing`，继续读取申请记录，直到得到最终结果。字段定义见[共享接口](../../shared/mcp-market.ts)。

## 手动接入已启动的本机服务

在「MCP 管理 → 手动接入」配置。先在本机启动你信任的无密钥、无收费、无副作用服务，并核对服务名称、端口、工具名和输入数据范围。服务名称与只读声明只能帮助核对配置，无法证明对端真实身份或约束其内部行为。手动接入的服务只给指定本人智能体的个人问答使用，配置与精选安装清单分别保存。

已有桌面登录会话通过同源 `POST /api` 传入以下 JSON。示例中的智能体编号换成当前账号已经创建的普通智能体编号。保存时提交完整清单，每次保存都会使旧工具引用失效。配置保存在本设备的账号数据库，模型不会收到配置权限。

```json
{
  "action": "mcp.configure",
  "input": {
    "services": [{
      "id": "reports",
      "url": "http://127.0.0.1:8181/mcp",
      "serverName": "report-reader",
      "tools": ["inspect"],
      "actors": ["agent-id"],
      "protocol": "2025-11-25"
    }]
  }
}
```

| 操作 | input | 用途 |
| --- | --- | --- |
| `mcp.list` | `{}` | 查看本账号已配置的本机服务 |
| `mcp.refresh` | `{"actorId":"agent-id","serviceId":"reports"}` | 读完这个服务的当前清单，不调用业务工具 |
| `mcp.refresh` | `{"actorId":"agent-id"}` | 分批刷新该智能体获准发现的全部服务 |
| `mcp.configure` | `{"services":[]}` | 清空当前账号手动接入的本机服务，保留精选安装 |

地址限 `http://127.0.0.1:端口/mcp`，端口从 1024 到 65535。禁止重定向、令牌、自定义请求头、任意路径和执行命令。配置只接受准确的工具名和智能体编号。服务自行声明的工具、模板及资源均不能扩大此授权。若工具声明会写入或破坏数据，宿主不装配它。

首次配置后建议主动刷新一次。模型通过已有的 `find_tool` 在本地查摘要。只指定服务或唯一匹配的工具时可以按需刷新。普通查询落空不会把查询广播给所有服务。正式调用前再次核对当前授权、服务身份、协议与输入结构。跨任务仅共享同一智能体、同一授权范围的检索简介，连接和待执行参数留在各自任务。未连接或未完成分页时，旧简介只供检索。新清单完整发布后，已移除的工具退出候选。

## 运行边界

- `McpBridge` 通过 Node.js 内建传输实现所需的 MCP 客户端功能。固定版本，协议不合时关闭连接。支持 [2025-11-25 生命周期](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)、[2026-07-28 无会话发现](https://modelcontextprotocol.io/specification/2026-07-28/changelog) 和 [HTTP JSON 或请求内 SSE](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)。2026 连接须在发现时返回可核对的服务身份。未开放服务端采样、交互式输入和常驻 HTTP 订阅，变更可手动刷新。
- R18 的进程边界由受信端持有。桌面不装配 stdio 启动器。独立受信宿主可注入按固定标识启动的适配器，按声明的进程树上限从通用外部进程池预占名额，确认退出才释放。`stdio.ts` 持有管道，校验 UTF-8 和帧长度，协议层只收发单条消息。B 插件与渲染器均不能获得进程句柄。当前测试只证明受信夹具与进程计数，未验证 Windows AppContainer 或 Job Objects 隔离。
- 应用不开放付费、远程凭据和写入。独立 Harness 的受信适配器可以提供原效果编号、原服务回执验证与只读查询接口。不能按原编号核对时保留待核状态。撤权、切换绑定、请求取消或断流都不会触发桥接层重发写请求。工具管理器统一决定是否重试。外部资源与模板按独立授权读取，并带外部来源标记。
- 本模块不接收模型提供方发起的远程调用。桌面宿主在本机执行授权检查和工具调度。模型可能收到用于回答问题的工具结果。请按材料的可见范围选择模型和服务。

## 自测

```powershell
node --test tests/harness-mcp.test.ts tests/host-connectors.test.ts tests/host-mcp-find-quality.test.ts
node --test tests/mcp-providers.test.ts tests/mcp-remotes.test.ts tests/mcp-installed.test.ts
node --test tests/mcp-compare.test.ts tests/mcp-suitability.test.ts tests/mcp-requests.test.ts tests/mcp-market-skills.test.ts
node --test tests/host-mcp-flow.test.ts tests/tools-missing.test.ts tests/material-tools.test.ts tests/local-file.test.ts
```

测试使用独立内存库、临时回环端口和仓库内受信夹具，要求测试环境允许本机进程通信及回环连接。不需要服务账号或真实密钥。
