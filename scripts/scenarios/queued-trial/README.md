# 离线待发箱与跨设备阅读位置

从仓库根目录运行。依赖项目自带的 Vite、Playwright Core、Node.js 24 和本机 Chrome 或 Edge。可用 `MAXFO_TEST_BROWSER` 指定浏览器可执行文件。运行环境需允许回环连接。

```powershell
node scripts/scenarios/queued-trial/run.mjs
```

程序会在 `.cache/queued-trial/run-*/` 创建本轮独立数据和构建目录。脚本只向本轮协作服务提交临时账号的模拟群消息。控制台显示本轮 `evidence` 目录，复核时将其作为参数传入。省略目录会复核仓库内[已保存的报告](../../../artifacts/queued-trial/README.md)。

```powershell
node scripts/scenarios/queued-trial/verify.mjs
```

复核程序检查截图和运行脚本摘要、客户端消息号与服务端消息号、附件请求数、手动选发及确认删除、双端登录与重启、已读同步以及阅读位置。它同时输出旧勾选、项目目标、变更通知等观察值。复核通过只代表所列断言成立。旧勾选和目标显示问题仍需结合报告判断。

## 与已有测试的关系

- [离线选发](../../../ui/checks/browser.test.mjs#L830)已有双账号私聊和附件测试。本例使用同账号的两台模拟设备和同一项目群，实际切断协作服务连接，并将目标变更、离线选择、跨日恢复、两端重启连成一次操作。
- [丢失回执](../../../tests/product-trace-extra.test.ts#L121)覆盖模拟超时、同文派工和单次工作记录。本例改用普通群消息，核对真实回环服务写入、断开连接、首次查询注入超时、群历史对齐及最终两端展示。
- [双端阅读](../../../tests/product-trace-extra.test.ts#L324)直接传入草稿和锚点。本例滚动实际聊天窗口，由界面自行保存，重启后再量取第一条可见消息及像素偏移。
- [收件范围变化](../../../ui/outbox-revision/outbox-revision.test.mjs)覆盖协作到期。本例群成员不变，群主实际裁定的目标改变，核对两类变化在待发箱内的区别。

另单独复跑了两个不需要模型答复的现有用例，均通过。

```powershell
node --test --test-name-pattern "点击存入待发箱|离线资格已过期" tests/offline-policy-review.test.ts
```
