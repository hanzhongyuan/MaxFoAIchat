# Windows 受信工作进程

`src/kernel/rpc/launcher.ts` 核准入口、复核摘要并准备临时副本。`worker-job.ts` 在 Windows x64 上为每次启动单独运行一个 `MaxFoWorker.exe`。调用方持有的是这个助手的子进程对象。Node 工作进程的直接父进程是助手。

## 运行约定

- 仅供内部受信启动器调用。参数依次为本棵树的进程上限、宿主正在使用的 `node.exe` 绝对路径及原有 Node 参数。上限包含工作根进程，允许 1 至 8。正式 RPC 启动器只用 1。多进程测试夹具单独声明上限。
- 宿主用 `spawn` 建立三个专用标准管道，禁用 shell，隐藏窗口。助手从三个管道取得同一创建方，只请求等待及有限查询权限，核对进程创建时间和 Node 映像路径。它不读取 RPC 数据，也不接受进程号或进程名作为清理目标。
- 助手先给匿名 Job 设置活动进程数上限和最后句柄关闭时回收。随后用 `CreateProcessW` 的 `PROC_THREAD_ATTRIBUTE_JOB_LIST` 在创建时绑定工作进程，用 `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` 只传递标准管道。工作进程的环境仅含 `SystemRoot` 和指向本次工作目录的 `TEMP`、`TMP`、`TMPDIR`。
- 助手独占不可继承的 Job 管理句柄。工作根正常退出时转发其退出码。宿主先退出时助手关闭本代 Job。助手异常退出时由 Windows 关闭最后句柄，回收本代进程树。标准输出及错误流直接连到工作进程。
- 参数无效、宿主核对失败、系统无法应用创建属性或上限时拒绝启动。助手内部错误及宿主先退出使用退出码 125，工作根也可能返回同一个值。服务发布仍以主机的 RPC 握手和就绪检查为准。

Job 负责单棵树的进程数量与生命周期。跨分区预留及释放由宿主负责。此实现未提供 AppContainer、文件 ACL、网络隔离、CPU、内存或磁盘配额。不得据此开放不受信插件。

## 构建和检查

在仓库根目录使用项目要求的 Windows x64 Node.js 24 和系统 .NET Framework 4.x 编译器。构建只读取本地源码，使用 `SystemRoot` 下的 `Microsoft.NET/Framework64/v4.0.30319/csc.exe`。

~~~powershell
node ops/worker/build.mjs
node --test ops/worker/worker.test.mjs
node --test tests/worker-job-runtime.test.ts tests/worker-job-lifetime.test.ts tests/kernel-tree-lifetime.test.ts
~~~

`buildWorker()` 按编译脚本和 C# 源文件摘要在 `.cache/worker/` 下缓存开发版。首次构建在独立目录完成后整目录发布。桌面打包向 `buildWorker(directory)` 传入已存在的本地 `runtime` 绝对目录，每次重新编译，独占新建 `MaxFoWorker.exe` 和 `MaxFoWorker.sha256`。相邻摘要用于核对文件一致性，无法单独证明发布者身份。

独立测试在专用临时目录将 `Probe.cs` 与相同启动代码一起编译。创建返回后，测试版用本次创建返回的句柄核验 Job 归属和管理句柄标志，发出同步信号并停在该处。测试只中断自己创建的助手，按管道关闭和有界夹具的超时核对回收。开发版与打包版均不编译 `Probe.cs`。其余用例直接运行正式辅助程序，覆盖字节流、参数、退出码、拒绝路径及深目录构建。
