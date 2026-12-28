# 开发约定

Windows 端的 Node.js 24 宿主独立于界面。Node 代码使用 ESM、TypeScript strict、erasableSyntaxOnly，所有相对导入都写文件后缀 .ts。避免 enum、构造函数参数属性以及运行时路径别名。只用根 package.json 集中管理依赖。新模块以各自目录下 index.ts 作为公共入口。命名导出，公开类型可在 TypeScript 直接导入。

单模块自测运行 `node --test tests/模块名.test.ts`。使用 node:test 和 node:assert/strict，测试数据用内存库或独立临时目录。禁止在测试中接入真实付费服务、外发或访问个人数据。时钟、模型、网络和授权判断应支持注入。集成路径必须复用实现，模拟组件须清楚区分。

## 本机验证

在仓库根目录执行。先用预检脚本定位缺少的文件与依赖。预检只检查静态条件，实际启动、网络和构建需要继续运行后面的命令。

```powershell
node scripts/check-environment.mjs --dev --full --browser --package
npm.cmd run typecheck
npm.cmd run build
npm.cmd run test:full
node --test --test-concurrency=1 "ui/*/*.test.mjs" "tests/*.test.mjs"
```

`npm.cmd run test:full` 会启动本机临时 PostgreSQL 和本机网络用例，结束后回收临时实例。`npm.cmd run test:browser` 只跑两份快速检查。上面的最后一条命令串行运行浏览器和页面集成测试，建议独占本机测试环境，期间勿再次构建同一份界面。Windows 与 macOS 桌面窗口和打包后的独立验证见 [桌面版](ops/desktop/README.md)。已执行结果与覆盖限制见[工程验收](docs/verification/practical.md)。

## 分层和存储

本地持久化使用 src/kernel/store/index.ts 导出的 Store，new SqliteStore(path) 默认 :memory:。每账号单独一个库。JSON 值采用独立命名空间如 harness.memory.revisions。读出的值是副本，变更后要显式 set。事务内禁止异步等待。

```ts
export interface Store {
  get<T>(bucket: string, id: string): T | undefined
  set<T>(bucket: string, id: string, value: T): void
  delete(bucket: string, id: string): boolean
  list<T>(bucket: string): T[]
  entries<T>(bucket: string): [string, T][]
  transaction<T>(fn: () => T): T
  close(): void
}
```

内核只处理通用机制。Harness 依赖契约和外界注入的策略，禁止依赖应用层。应用组织账号、工作区、群、授权、验收，向宿主提供能力。渲染端不引用 Node 或直接读库。云端仅处理身份与协作同步，不代跑智能体。具体规则以 09 及 11 号设计文稿、适用表和各分稿为准。
