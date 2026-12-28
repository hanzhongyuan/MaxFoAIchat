# P36 个人知识跨设备只读同步

针对[场景原表 P36](../../20-产品设计/20261227-首版验收场景.csv#L37)，在两个独立工作台会话中验证了同账号个人知识的只读同步。写端先发布甲、乙、丙，再发送三页新清单。读端只收到第一页时，原有三份仍可见。独立撤回乙之后只剩甲、丙。换批并收齐三页后，旧批第二页迟到，乙仍不可读。

与[原联测](p36.md)中直接调用 Harness 交接接口的测试相比，首轮四项工作台用例从登录、添加资料、选择同步到原文读取都走 `Session.call`。另有两项使用真实 `SyncClient` 和 `KnowledgeManager` 构造局部恢复、逐项授权和并发启用条件。后续又检查了读端离线期间的同名换版，以及写端批量撤回中断后的恢复。

## 运行路径

1. [知识面板](../../ui/knowledge-sync/KnowledgeSync.vue)默认保留本机模式。用户勾选个人资料并确认后，工作台提交选择时看到的版本号。过期窗口必须重新核对。首次确认由个人归档中先到的有效声明确定发布设备。撤回全部后仍保留该设备的发布资格。
2. [知识服务](../../src/harness/knowledge/index.ts)按单条资料核对当前版本、时效、正文完整性以及读取、原文、保留和交接权限。[发布组件](../../src/host/knowledge-sync/index.ts)复核敏感字段，只编码标题与正文。工作区原件、路径、附件、提炼任务、模型配置和整库快照都不在发送字段中。用户导入的文字会随所选正文同步。单次最多选择 256 份，标题和正文的 JSON 编码总量上限为 8 MiB。
3. [个人历史](../../src/app/sync/index.ts)负责加密传输和连续序号检查。[云端](../../src/cloud/chat/messages.ts)从已认证的会话记录实际提交设备。知识组件依赖云端提供的设备归属，忽略正文自报的设备号和没有设备来源的旧消息。[工作台刷新](../../src/host/desk.ts)复用[个人记忆同步](../../src/host/library.ts)刚取得的私有历史，知识与记忆各自识别自己的消息。
4. [读端清单](../../src/host/knowledge-sync/catalog.ts)按批次暂存新资料。新正文按 64 KiB 分片，已有资料可整页复用编号。只有字节长度、摘要、内容和全部条目核对成功才发布新清单。独立撤回通知按资料及其本次授权立即清除可见副本和暂存页。旧批次不能将其恢复。重登时按个人历史重建只读清单。
5. 本机删除已分享资料时会发送撤回通知。若中断发生在本机删除之后，下一次写端刷新根据持久删除记录补发。局部恢复造成的资料缺失只提示待核对，并保留之前的授权。读端离线时隐藏同步标题，打开原文也要求重新联网核对。

## 实测证据

| 新增用例 | 观察结果 |
| --- | --- |
| [默认本机与账号隔离](../../tests/p36-knowledge-handoff.test.ts#L84) | 未确认及夹带另一设备本地编号时，归档和文件请求均为零。只选一份后发出三条加密历史消息，文件请求和模型调用均为零。接收端保留自己的同名资料和私有记忆，选中的 Markdown 标题、换行与正文逐字一致。未选中的资料及另一账号均不可读。 |
| [长文三片与重登](../../tests/p36-knowledge-handoff.test.ts#L128) | 第一片发出后，在第二片暂停。读端断线、重登，旧项仍在。原发布设备的第二窗口撤回乙并切换批次。旧片放行后不会改变新清单。重新明确选择长文后，三片重组结果等于原文。 |
| [缺件、权限和删除记录](../../tests/p36-knowledge-handoff.test.ts#L189) | 逐项禁止交接、保留、原文或读取时，个人归档始终为空。模拟本地清单缺项后，写端保留此前选择并提示待核对。只有明确撤权后才补发通知。重建同步组件并刷新两次，归档只增加一条撤回消息。 |
| [两个设备同时启用](../../tests/p36-knowledge-handoff.test.ts#L244) | 先到的设备取得发布资格。后到设备只发出声明，未发送资料。读端在正文中自报发布设备号不能撤回资料。写端重新明确分享后，重放旧授权的撤回消息也不会影响新授权。 |
| [离线和回执丢失](../../tests/p36-knowledge-handoff.test.ts#L300) | 离线时读端标题清单为空，原文读取被拒绝。云端接受撤回后切断写端响应，读端已无法读取。写端重登后清单为空，首次三条历史和撤回合计四条，无重复撤回。 |
| [三页清单与迟到复用页](../../tests/p36-knowledge-handoff.test.ts#L330) | 第一页为新增丁，第二页复用甲、乙、丙，第三页计划新增戊。第二页发送前暂停，撤回乙，再完成新批的丁、甲丙、戊三页。最后放行旧批甲乙丙页，读端仍只有甲、丙、丁、戊。 |

## 批量撤回中断与重新授权

写端确认撤回甲、乙、丙后，云端已接受甲的撤回，但回执丢失。修复前，写端重登显示没有待处理项，读端仍能查看乙、丙的标题和正文。原先只有本机删除记录能触发补发，取消勾选的资料仍在本机，重登时无法得知剩余两项也应撤回。

[修复后](../../src/host/knowledge-sync/index.ts#L143)，写端在发送首条撤回前，按账号和设备在本机保存每份待撤资料的编号及本次授权序号。联网刷新时先核对个人历史，只补发原授权仍有效的撤回。已撤回或已重新授权的条目会从待处理清单中移除。

| 后续用例 | 实测结果 |
| --- | --- |
| [读端离线时同名换版](../../tests/p36-device-interleave.test.ts#L62) | 写端删除旧稿，另建同名新版并发布，同时修订一条个人记忆、删除另一条。读端重登后能读新版与保留的目录，旧编号失效，本机同名资料仍在。修订过的记忆可查两版，删除项的历史不可读。 |
| [撤回全部时首条回执丢失](../../tests/p36-device-interleave.test.ts#L101) | 读端先确认甲不可读。写端重登后，分享清单和读端标题均为空，甲乙丙的正文均无法读取。 |
| [首条发送前或第二条送达前断线](../../tests/p36-withdraw-remainder.test.ts#L114) | 原有甲乙丙丁，改选甲戊。重登分别补撤乙丙丁或丙丁，读端只见甲。再刷新两次没有重复撤回。新选的戊仍在本机，撤回恢复流程没有发布戊。 |
| [同一资料重新授权](../../tests/p36-regrant-boundary.test.ts#L108) | 旧窗口撤回乙后断线，另一窗口撤回丙再重新分享。旧窗口恢复时，若丁的原授权仍在，只补撤丁。若丁也已撤回，归档没有新增消息。两种情况下读端均可查看甲和重新授权的丙。 |
| [未确认或版本过期](../../tests/p36-regrant-boundary.test.ts#L143) | 两种提交都被拒绝。重登并再次刷新后，分享清单及个人归档均保持原状。 |

补发依赖原发布设备保留本机待处理记录并重新联网。撤回逐条生效，中断期间尚未送达的撤回仍须等待补发。重新授权用例使用相同设备身份和独立的本地数据快照，模拟旧窗口暂时离线，未验证两个窗口同时写入同一份待处理记录。

## 复跑与范围

使用 Windows、Node.js 24.19.0、临时账号、独立本机 SQLite 库、内嵌协作服务及合成资料。首轮第一组通过 46 项，其中包括[个人知识交接](../../tests/p36-knowledge-handoff.test.ts) 6 项和[归档设备来源](../../tests/private-device-origin.test.ts) 3 项。原有知识清单交接另跑 1 项通过，合计 47 项。TypeScript 检查通过。以下命令在仓库根目录执行。

```powershell
node --test --test-concurrency=1 tests/p36-knowledge-handoff.test.ts tests/private-device-origin.test.ts tests/harness-knowledge.test.ts tests/host-library.test.ts tests/host-knowledge-gaps.test.ts tests/host-knowledge-restart.test.ts
node --test --test-name-pattern="两端 Session 查同一知识清单" tests/p36-catalog.test.ts
node node_modules/typescript/bin/tsc --noEmit --pretty false
```

批量撤回[修复](../../artifacts/review/fix-withdraw-OMu2EO/withdraw.diff)前后，协作台运行同一组 25 项测试。[修复前](../../artifacts/review/fix-withdraw-OMu2EO/before.json)通过 24 项，仅首条撤回回执丢失一例失败。[修复后](../../artifacts/review/fix-withdraw-OMu2EO/after-d738d356-c9f6-4610-95a2-9cdee12be3c7.json)全部通过。另行复验两处断线和重新授权等 6 项，全部通过。首轮与后续回归有重合，分轮统计。回执链接指向本机归档，复跑无需这些文件。

```powershell
node --test --test-concurrency=1 tests/p36-device-interleave.test.ts tests/p36-knowledge-handoff.test.ts tests/p36-concurrent-pages.test.ts tests/private-device-origin.test.ts tests/host-library.test.ts
node --test --test-concurrency=1 tests/p36-withdraw-remainder.test.ts tests/p36-regrant-boundary.test.ts
```

读端只读展示，未把副本写进本机知识库，不能直接用于本机搜索、模型提炼或智能体引用。当前只支持一个发布设备，未实现转移发布资格和双向编辑。撤回在通知送达并核对后生效，不会抹除已复制的明文或个人历史中原有的密文。上述测试不覆盖物理多机、远程部署或浏览器渲染。
