# Windows 桌面版架构与集成约定

## 交付结构

- `desktop/main.ts`：Electron 主进程、单实例窗口、子进程生命周期、键盘命令及受校验 IPC。
- `desktop/preload.ts`：隔离世界内仅公开 `window.desktop`。
- `desktop/backend.ts`：Node 24 独立 Express 服务、SQLite 数据迁移/备份与附件 IPC。
- `scripts/build-desktop.mjs`：将 main/preload 编译到 `desktop/dist/`，将后端 bundle 到 `desktop/runtime/server.mjs`，复制 Node 24、最小 SQLite native 运行依赖和 schema，并生成本地 ICO。
- `electron-builder.config.cjs`：使用 `desktop/` 最小应用目录，桌面代码进入 asar，`desktop/runtime` 与 `client/dist` 作为 extraResources。应用文件显式排除工作区 node_modules；SQLite 原生依赖只从 runtime 专门复制一次。Electron 只保留 zh-CN / en-US。
- `desktop/installer.nsh`：定义 `APP_BUILD_DIR="${PROJECT_DIR}\\release\\win-unpacked"`，由 NSIS 原生 Unicode 逐文件释放到 `$INSTDIR`，不再套 ZIP/7z 解压或二次复制。使用 `nsProcess::_FindProcess` 检查运行中的主程序，运行时拒绝覆盖；卸载保留用户账本。
- `scripts/launch-desktop.mjs`：读取当前用户 NSIS 注册表的 InstallLocation，支持已安装程序位于其他磁盘；未找到有效注册位置时才使用原默认路径或开发缓存。
- `scripts/build-portable.py`：将相同的 51 个 `win-unpacked` 负载文件打为普通 ZIP，另含 ASCII `Start-Workbench.cmd` 和中文使用说明。ZIP 新建在工作区外，解压后从用户选定目录直接运行，不使用自解压临时运行目录。启动脚本将 `WORKBENCH_DATA_DIR` 指向本目录 `data`、禁止自动旧账本迁移并清除继承的 Node 启动选项；已有安装版数据需先备份，再在两版均退出后手动迁移。便携 ZIP 使用独立的 `portable-manifest.json` 和 `.zip.sha256`，不覆盖 NSIS 发布清单。

应用标识为 `cn.engineering.workbench`，显示名称为“工程工作台”。仓库根目录 `release/` 是构建输出目录，包含 `release/win-unpacked/工程工作台.exe` 和 NSIS 安装包；由于工作区继承的完整性标签，`release/` 下的 EXE 可能不能写入正常目标，不能直接作为最终交付文件。最终安装器通过工作区外的发布目录交付，发布流程见下节。NSIS 为中文辅助安装向导，显示安装目录选择页，每用户安装、不需要管理员权限，创建桌面和开始菜单快捷方式；不配置自动更新。`npmRebuild` 与 `nodeGypRebuild` 均禁用，better-sqlite3 使用独立 Node 24 runtime 而不是 Electron ABI。

## 安装器与对外发布

`pnpm desktop:dist` 在打包结束时自动调用 `desktop:publish`。`scripts/publish-desktop.mjs` 以流式方式将安装器写入工作区外新建的文件，并生成安装器、`.sha256` 和 `release-manifest.json`。默认发布目录按源码盘符计算为 `<源码盘符>:\EngineeringWorkbench-Releases\1.1.1`（源码在 F: 时为 `F:\EngineeringWorkbench-Releases\1.1.1`）；可用 `WORKBENCH_RELEASE_DIR` 修改，但脚本拒绝工作区内的目标目录。对外交付应使用该发布目录中的文件，不使用源码 `release/` 下可能继承低完整性标签的 EXE。

本机工作区 `F:\AI工程工作台` 目录及其 installer/Electron EXE 继承 `Mandatory Label\Low Mandatory Level:(NW)`。从工作区启动的 installer PID 27520 的令牌 IL 为 4096，启动它的 Python IL 为 12288；安装到正常标签目录时，ZIP 和 NSIS 原生逐文件释放都出现无法写入文件错误。将安装器流式写入工作区外正常标签目录后，英文与中文自选安装路径均已通过隔离安装；中文目录安装后的直接启动也通过 health 检查并正常退出。此前将中文父目录认定为根因的说法已撤回，安装向导支持中文父目录。整个过程中未修改任何既有 ACL 或完整性标签。

## 构建

先由工作区主构建生成 `client/dist`，再执行：

```powershell
node scripts/build-desktop.mjs --runtime-node "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
pnpm exec electron-builder --config electron-builder.config.cjs --win --x64
```

构建脚本也支持：

- `--root <workspace>`：指定工程根目录。
- `--runtime-node <Node24.exe>`：指定将被复制进应用的 Windows x64 Node 24 可执行文件。默认使用运行脚本的 `process.execPath`。
- `--smoke-test`：在生成资源后运行一次隔离 runtime 测试，验证临时 legacy DB/WAL 迁移、附件复制、health API、`.backup` 数据库与附件备份、附件 IPC 校验和有序退出；测试完成后清理自己创建的临时目录。

运行前置检查会拒绝非 Windows x64 Node 24、缺少的 client dist/schema、缺少 better-sqlite3 的 `.node` 二进制。builder 的 `dir` target 产生 `win-unpacked`，NSIS target 同时产生安装程序。

根 `package.json` 配置直接 `esbuild` 开发依赖及桌面脚本。`pnpm desktop:prepare` 校验桌面 TypeScript、检查 Electron 并准备 runtime，要求已有前端构建产物；`pnpm desktop:pack` 和 `pnpm desktop:dist` 均先构建前后端和 runtime，再分别生成解包程序或 NSIS 安装包。`pnpm desktop:start` 调用开发态启动器，`pnpm desktop:dev` 构建后启动；测试入口为 `pnpm test:desktop` 与 `pnpm verify:desktop`。桌面配置放在 `desktop/tsconfig.json`。根依赖为 Electron `45.5.0`、electron-builder `26.18.0`、esbuild。

## 运行时与数据

主窗口以 `app.getPath('appData')/EngineeringWorkbench/data` 保存正式数据（Windows 通常为 `%APPDATA%/EngineeringWorkbench/data`）：

- SQLite：`workbench.sqlite`，SQLite WAL 仍由 better-sqlite3 管理。
- 附件：`uploads/`。

`WORKBENCH_DATA_DIR` 可将整个数据目录指向测试隔离目录。迁移测试可以显式使用 `WORKBENCH_LEGACY_DATA=<源data目录>`；未设置时，构建脚本写入 `desktop/runtime/legacy-source.json`，其中仅记录构建源工程的 `data/` 路径，不复制数据库或凭证。`WORKBENCH_DISABLE_LEGACY_MIGRATION=1` 可完全关闭迁移。

只在目标目录为空时迁移；迁移通过 better-sqlite3 `.backup()` 读取旧 SQLite（包含 WAL 中已提交事务），同时复制普通附件文件。不会覆盖或删除旧源目录；目标已有内容时跳过。迁移先在同级临时目录构建并提交。备份由后端调用 `.backup()` 写入用户在主进程系统文件夹对话框中选择的目录，生成时间戳备份目录，其中有 `workbench.sqlite` 和 `uploads/`；不允许备份写入应用数据目录内部。

## UI / IPC 集成

在客户端全局类型中声明 `window.desktop`，具体接口为：

```ts
interface DesktopBridge {
  isDesktop: true;
  getInfo(): Promise<{ version: string; dataDirectory: string; platform: string }>;
  openDataDirectory(): Promise<void>;
  backup(): Promise<{ cancelled: boolean; path?: string }>;
  openAttachment(relativeUrl: string): Promise<void>;
  onCommand(callback: (command: string) => void): () => void;
}
```

`openAttachment` 仅接受由服务生成的 `/uploads/<UUID>.(png|jpg|webp|pdf)` 地址，后台再用正则、`lstat` 普通文件检查并返回文件名；主进程二次检查文件后用系统默认应用打开。该 IPC 不接收外部路径。

主窗口是 1360×860，最小 1000×680，Windows hidden titlebar overlay 高度 36px。UI 顶部需提供 `.desktop-titlebar`（高度 36px、`-webkit-app-region: drag`），其中交互按钮应声明 `-webkit-app-region: no-drag`。窗口 ready-to-show 后才显示。原生菜单栏隐藏，主进程快捷键发送命令：Ctrl+N `new`，Ctrl+F `search`，Ctrl+R `refresh`，Alt+1..6 分别发送 `navigate:dashboard/transactions/ledger/contracts/suppliers/projects`，F1 `help`。UI 用 `onCommand` 监听并在卸载时调用取消订阅函数。

窗口启用 context isolation、sandbox，关闭 node integration；导航只能停留在随机端口上的 `127.0.0.1` 自身 origin，弹窗一律拒绝。Electron 主进程通过 Node 子进程 IPC 接收随机端口；关闭窗口会先优雅停止 Express/SQLite，超时则 kill 后台。

## 窗口及安装测试

建议将自动化/手工 UI 测试执行环境隔离为：

```powershell
$env:WORKBENCH_DATA_DIR = Join-Path $env:TEMP 'ew-window-test-data'
$env:WORKBENCH_DISABLE_LEGACY_MIGRATION = '1'
& '.\release\win-unpacked\工程工作台.exe'
```

安装器验收应使用专用 appId/GUID、隔离安装目录和上述独立数据目录，不覆盖正式安装或访问正式账本。测试需覆盖首次 ready-to-show、single instance、主窗尺寸与 titlebar overlay、六个 Alt 导航命令/快捷键、Ctrl+N/F/R、F1、备份取消与成功、目录打开、合法/无效附件打开、外链/弹窗拦截、重复启动聚焦、关闭后 Node 子进程退出。测试后确认临时目录中 DB 正常，且正式用户目录/旧 `F:\AI工程工作台\data` 未被写入或删除。

自动化迁移用例可改为新建空 `$env:WORKBENCH_DATA_DIR`、设置 `$env:WORKBENCH_LEGACY_DATA` 为专用 fixture 并清除 `WORKBENCH_DISABLE_LEGACY_MIGRATION`，启动后核对 WAL 提交记录与附件；绝不要将应用测试目标设为现有旧数据目录。

## 已知边界

- 1.1.0 增加独立的材料报价目录与数据库 schema 2；新增表和索引按启动迁移，保留现有财务记录及附件，不将报价写入流水。1.1.0 验收与 1.0.0 历史安装验收分别记录于 VERIFICATION.md。
- Electron 渲染进程 IPC 权限按主窗口 sender 和本地端口 origin 校验；前端仍需按约定对命令做路由/动作分发。
- 安装程序尚未代码签名，Windows SmartScreen 可能显示发布者未知警告。
