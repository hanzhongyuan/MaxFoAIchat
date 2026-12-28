# 从干净源码验证 MaxFoAIchat

**候选源码能独立安装、构建和运行。** 核查起点 `d155364` 只有设计资料，尚未收录应用、锁文件和测试。直接检出这个提交无法执行 `npm ci`。下列结果对应 2026-12-28 凌晨的工作区副本，验收后续提交时需从该提交导出并重跑。

## 独立复建结果

在 Windows x64、Node.js v24.19.0 和 npm 11.17.0 上，按下文所列工程入口取 Git 已跟踪和未忽略的候选文件，放进项目外的新目录。副本不含 `.git`、原有依赖、界面产物、账号或评测缓存。清除本次子进程继承的 `MAXFO_*`、`NODE_PATH` 和 `NODE_OPTIONS` 后，使用锁文件对应的本机 npm 包缓存离线安装。此次未测公网下载。

默认测试和打包校验使用本机时间 02:37 取出的 608 个工程文件。目录名含中文和空格，按 Windows CRLF 换行模拟检出，同时保留 [Git 属性](../../.gitattributes)指定的例外。浏览器测试另用 02:33 取出的同类副本。验证期间工作区的交付授权、内核装配和复核脚本仍有更新，结果仅覆盖相应副本。

检查应用、桌面、测试与构建入口后，未发现依赖原开发者盘符或用户目录的运行路径。宿主默认根据模块位置查找 `dist/`，数据目录可通过 `MAXFO_HOME` 指定。独立目录实测在构建前请求 `/health` 返回 200，首页返回 404，检查进程存活不能替代检查页面。

| 核查项 | 结果 |
| --- | --- |
| 工程安装与编译 | `npm ci --offline` 安装了 96 个包。宿主与 Vue 类型检查通过，Vite 在没有旧产物的情况下生成首页、脚本和样式。 |
| 默认测试 | 共 1,159 项，**1,136 项通过，0 项失败，23 项跳过**。跳过的包括外部题库 18 项、PostgreSQL 2 项、真实便携包及离屏窗口各 1 项、P27 历史归档 1 项。修订后的换机接管、任务临时副本、年报组件和工具检索用例均通过。 |
| 桌面宿主 | 允许本机回环连接后，`desktop:verify` 通过。验证了宿主启动、匿名访问拦截、页面资源、窗口会话、临时账号注册、错密拒绝、再次登录和退出。 |
| Windows x64 打包 | 另备与 npm 模块内 SHA-256 一致的 Electron 42.11.18 缓存包，离线解压后运行 `node ops/desktop/package.mjs --check` 通过。核对了安装器载荷、ZIP、包内 Node.js 和许可，并用包内运行时验证注册与重新登录。未安装应用，未保留发布包。 |
| 浏览器 | 运行当时的 `test:browser`，即 [browser.test.mjs](../../ui/checks/browser.test.mjs) 和 [settings.test.mjs](../../ui/features/settings.test.mjs)，14 项全过。该次只覆盖这两份文件。 |
| 云端文件范围 | 参照 [Dockerfile](../../ops/cloud/Dockerfile) 另建目录，仅放 `package.json`、`package-lock.json`、`src/cloud/` 和 `src/kernel/store/`。离线执行 `npm ci --omit=dev --ignore-scripts` 安装了 56 个包。SQLite 服务在随机回环端口启动，`/healthz` 返回 HTTP 200 和 `{"ok":true}`，随后正常退出。本轮未构建 Linux 镜像或启动 PostgreSQL。 |

## 交付前先检查文件

在仓库根目录检查交付范围。`ls-tree` 应列出 12 个入口，`status` 列出的变动不会随当前 `HEAD` 一起导出。交付前应确认所需文件均已收录到目标提交。

```powershell
$items = '.gitattributes', '.gitignore', 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts', 'src', 'ui', 'desktop', 'ops', 'scripts', 'tests'
git ls-tree --name-only HEAD -- $items
git --no-optional-locks status --short --untracked-files=all -- $items
```

- 保留以上六个文件和六个目录内的工程文件。尤其要保留[年报输入](../../scripts/scenarios/annual/ledger.csv)、[工作流样本](../../scripts/evals/workflows/scenarios.json)及其[许可](../../scripts/evals/workflows/LICENSE)、`tests/fixtures/`、`desktop/bridge.d.ts` 和 `ops/desktop/node/` 下的版本摘要与许可。只复制 TypeScript 文件会漏掉这些输入。
- 排除 `node_modules/`、`dist/`、`release/`、`.local/`、`.cache/`、`artifacts/`、个人环境文件、账号数据和私钥。过滤应覆盖子目录。核查中观察到 [retailtransfer](../../scripts/evals/retailtransfer/README.md) 自己的 `.cache/` 存有上游题库，直接复制整个 `scripts/` 会混入本机数据。
- 曾在浏览器测试期间观察到 `ui/components-switch/maxfo-switch-*/owner/demo.vault` 出现在未跟踪文件中。现有[测试目录助手](../../ui/checks/test-directory.mjs)将账号统一放在根目录的 `.cache/`。已用 `git check-ignore` 验证五类旧路径均被排除。
- 本机 npm 11.17.0 的 `npm.cmd pack --dry-run --json --offline --ignore-scripts` 清单漏掉了 `package-lock.json` 和 `.gitignore`。直接分发该包会导致接收方无法用 `npm ci` 还原依赖。可从已收录工程的提交执行 `git archive`，或使用包含锁文件的源码 ZIP。

## 在新目录复验

将交付源码解压到项目外的独立目录，避免从上级目录继承 `node_modules`。使用 Node.js 24.15.0 至 24.x，进入该目录逐条执行。任一步失败应保留该步的错误记录。

```powershell
node --version
npm.cmd --version
npm.cmd ci --no-audit --no-fund
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
npm.cmd run desktop:verify
```

构建完成后，`npm.cmd start` 会打印本机页面地址。首次联网安装依赖要能访问锁文件中的 `registry.npmjs.org` 和 `registry.npmmirror.com`。已有匹配平台的完整 npm 包缓存时，可以为 `ci` 加上 `--offline`。

| 另行验证的范围 | 需要准备的内容 |
| --- | --- |
| 浏览器交互 | 先构建界面，再使用 Chrome、Edge 或 `MAXFO_TEST_BROWSER` 指定的 Chromium。用 `node --test --test-concurrency=1 "ui/**/*.test.mjs"` 运行全部界面测试。 |
| PostgreSQL | 按[临时数据库说明](../../ops/cloud/README.md#检查)准备独立测试二进制，再运行 `npm.cmd run test:full`。默认测试不会自动安装这些文件。 |
| Windows 桌面发布 | [打包步骤](../../ops/desktop/README.md)还需要 Electron 二进制、.NET Framework 编译器、与构建进程同版本的 Node.js 摘要和许可。项目已附 v24.19.0 的记录。独立安装后只有 Electron 的 npm 模块，首次加载会在缺少程序时尝试下载。离线机器需另备匹配的 Electron 缓存，实际安装和窗口检查另行执行。 |
| 外部题库及历史回放 | [评测说明](../../scripts/evals/README.md)列出按需准备的数据。没有题库缓存或指定归档时，相关用例可以跳过。跳过数应单列。 |
