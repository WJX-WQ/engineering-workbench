# 工程工作台 Rust 迁移实施记录

状态日期：2026-12-05，Asia/Shanghai。Rust `2.0.0-beta.1` 已完成业务核心、Tauri 桌面适配、前端优化和本机隔离成品验收，已生成安装包与便携 ZIP。Electron 1.1.1 正式安装、账本与附件继续保留；Rust Beta 使用独立标识与数据目录。本文记录实际架构、操作与验证状态；性能数字已由同机实测更新。最终结果、文件哈希与未覆盖场景见 [验收记录](<RUST-BETA-ACCEPTANCE.md>)。

## 当前实现与验证状态

已采用 **Tauri 2 + Rust + 现有 React/Tailwind 界面**。业务、数据库、附件和桌面能力已由 Rust 承接，成品不携带 Electron、Node、Express 或 better-sqlite3 运行时。Node/pnpm 仍用于前端构建、开发测试和旧 Node 后端兼容对比。Windows 成品使用系统 WebView2，仍可能包含多个进程。

| 范围 | 当前状态 | 证据或边界 |
|---|---|---|
| 新旧业务兼容 | 已通过 114 个完整请求响应对比 | [严格兼容报告](<../test-results/rust-compat/run-COg5XH/report.json>)；实际启动 Rust CLI，包含成功、错误和嵌套结果，仅归一化 `created_at` / `updated_at` |
| Rust 测试 | 已通过 21 项：9 项桌面层 + 12 项核心层 | 核心覆盖账务、节点、报价、事务回滚、schema 迁移、错误序列化及原 Zod 的 73 个校验样例；桌面层覆盖路径、附件与备份导入等 Rust 逻辑 |
| Node 回归 | 已通过 41 项 | 保留旧后端和前端适配测试，用作迁移基线 |
| Tauri 实际窗口与真实 IPC | 已通过 23 项成品验收 | [中英文路径与重启记录](<../test-results/rust-desktop/run-s90kHV/evidence.json>)；覆盖业务、附件预览、窗口控制和快捷键 |
| Windows 原生备份导入 | 已通过 10 项成品验收 | [真实目录选择器与数据核对记录](<../test-results/rust-dialogs/run-Oj3BOw/evidence.json>)；包含取消、非空拒绝、清单校验与导入页面重载 |
| NSIS、ZIP 和安装隔离 | 已通过本机成品验收 | [安装取消与完整中文路径安装、12 项安装成品桌面检查、便携中文目录整体移动](<RUST-BETA-ACCEPTANCE.md>)；本机已有 WebView2，缺少该运行时的干净系统尚未实测 |
| 启动、CPU、内存和最终包体积 | 同机实测与发布哈希已完成 | 首次启动 1.807 秒、重复平均 1.514 秒；空闲私有工作集 139.61 MiB；包体积与比较定义见 [验收记录](<RUST-BETA-ACCEPTANCE.md>) |

迁移范围包含工作台、项目、财务流水、合同与收付款节点、材料商、独立材料报价、附件、备份导入、桌面窗口和快捷键。多人协作、云同步、移动端、自动更新和新增业务模块不在本轮范围内。

## 实际架构

原 Electron 基线由主进程启动独立 Node 服务，经本机随机端口提供页面和 HTTP API，见 [旧桌面架构](<DESKTOP-ARCHITECTURE.md>)。Rust 成品从打包资源加载界面，业务请求经 Tauri IPC 进入专用工作线程，不启动本地 HTTP API 服务。

```mermaid
flowchart TB
    UI[React 与 Tailwind 页面] --> Adapter[API 与桌面桥接适配]
    Adapter --> IPC[Tauri 受控 IPC]
    IPC --> Worker[数据库专用工作线程与串行队列]
    Worker --> Core[workbench-core 业务与校验]
    Core --> DB[(bundled SQLite)]
    Worker --> Files[附件、在线备份与显式导入]
    Files --> Data[uploads 与独立备份目录]
    IPC --> Desktop[窗口、目录选择与系统默认程序]
    UI --> Protocol[受限附件资源协议]
    Protocol --> Data
```

| 层 | 已实现的选择与入口 |
|---|---|
| 桌面壳 | Tauri 2，Windows 10/11 x64；独立 Beta 标识、单实例、原生目录选择和窗口控制，见 [入口](<../src-tauri/src/main.rs>) 与 [Tauri 配置](<../src-tauri/tauri.conf.json>) |
| 前端 | 复用 React、Tailwind、Vite；[API 适配](<../client/src/api.ts>) 保留 `api.get/post/put/delete`，Tauri 内调用 `api_request`，Web/Electron 模式继续使用 HTTP；[原生桥接](<../client/src/native.ts>) 适配窗口、附件和备份 |
| 业务核心 | 独立 [workbench-core crate](<../src-tauri/crates/workbench-core/README.md>)；不依赖 Tauri，不启动 HTTP，Rust 对 JSON 输入重新验证；错误结构为 `{status,error,details?}`，没有明细时省略 `details` |
| 数据库 | rusqlite + bundled SQLite；保留 schema 2，支持旧 schema 1 升级至 2；未来 schema 在持久化 PRAGMA 或结构写入前返回 409 |
| 并发与事务 | [单一数据库工作线程](<../src-tauri/src/worker.rs>) 串行处理业务、附件写入、备份和导入；写业务使用 `BEGIN IMMEDIATE`，失败回滚；文件 I/O 不在界面线程执行 |
| 附件 | 二进制 IPC 上传，数据库保留 `/uploads/UUID` 地址；显示时映射到受限资源协议，系统打开通过受控命令；不提供任意文件或 shell 执行能力 |
| 构建 | 本机独立 Rust 1.100.1 / MSVC / Windows SDK，x64 静态 MSVC CRT；Node/pnpm 构建静态前端；依赖声明见 [Cargo 清单](<../src-tauri/Cargo.toml>) |

`api_request` 接受已有业务的 method/path/body，由核心按已实现路由分派，不接受 SQL。附件仍限制 10 MB，并执行用途、扩展名、MIME、文件头与引用校验；路径限制在附件目录，拒绝越界和重解析路径。页面预览与系统打开的成品行为仍需以真实窗口验收为准。

## 业务与账本兼容

| 规则 | 实现口径 |
|---|---|
| 金额与精度 | 使用整数分，单笔上限 9,000,000,000,000 分；数据库用 i64，汇总用 i128，返回 JSON 前检查 JavaScript 安全整数范围，溢出明确报错 |
| 流水与余额 | 收入、支出、退款及项目/合同/材料商归属沿用旧版；修改、删除后从真实流水重算 |
| 收付款节点 | 保留方向、关联、部分支付、禁止超额、结清状态及实际日期推导；验证与写入在同一事务内 |
| 材料商 | 保留采购合同合计、净支出、应付及预付口径；材料商与合同同时关联不重复计入 |
| 材料报价 | 保留税价、搜索、精确筛选、排序、历史和比价；报价不生成财务流水，也不影响合同或材料商余额 |
| 最新报价分组 | 按材料商、材料、规格、品牌、单位和税价口径先取最新，再应用日期及价格筛选；同日沿用 ID 顺序 |
| 日期 | 严格验证真实 `YYYY-MM-DD`，默认 Asia/Shanghai 业务日期，保留到期和逾期规则 |
| 附件 | 保留原用途与格式；引用须对应实际合规文件，备份导入校验附件引用完整性 |

基线来自 [原校验器](<../server/src/validation.ts>)、[原账务仓储](<../server/src/repository.ts>)、[原材料报价查询](<../server/src/material-prices.ts>) 和 [原数据库结构](<../server/src/schema.sql>)。114 个兼容请求已比较完整成功和失败结果；这组固定场景并不代表所有输入、故障或业务组合均已覆盖。

## 数据隔离、备份与旧版导入

实际 appId 为 `cn.engineering.workbench.rust.beta`。Rust 不自动扫描、迁移或打开 Electron 正式账本；数据目录解析及正式目录保护见 [路径实现](<../src-tauri/src/paths.rs>)。

| 运行方式 | 业务数据 | WebView2 缓存 |
|---|---|---|
| 安装版 / 无便携标记的 EXE | `%APPDATA%\EngineeringWorkbenchRustBeta\data` | `%APPDATA%\EngineeringWorkbenchRustBeta\WebView2` |
| ZIP，EXE 同目录有 `portable.flag` | EXE 同目录的 `data` | EXE 同目录的 `webview2-cache` |
| 设置 `WORKBENCH_DATA_DIR` | 指定的绝对路径优先于便携模式 | 同级 `.<目录名>-webview2-cache` |

业务目录包含数据库 `workbench.sqlite` 和附件目录 `uploads`。程序拒绝使用 Electron `%APPDATA%\EngineeringWorkbench\data`、源码旧 `data` 及与这些目录重叠的位置。缓存不属于账本备份；移动便携版前先完整退出，再整体复制解压目录。

“立即备份”通过 SQLite Backup API 生成含已提交 WAL 数据的快照，再复制附件；业务写入、附件写入与备份在同一工作线程串行执行。备份生成 `backup-manifest.json`，记录版本、schema、文件数量、大小与 SHA256，并检查数据库完整性、外键和附件引用。保存位置须在业务数据目录之外，失败会尝试清理本次创建的备份文件夹。实现见 [备份与导入](<../src-tauri/src/backup.rs>)。

旧版数据导入步骤：

1. 在 Electron 旧版“数据与备份”执行“立即备份”，保留整个备份文件夹中的数据库及附件；旧版备份可能没有校验清单。
2. 打开独立 Rust Beta，在录入任何业务或上传附件前，进入“数据与备份”，选择“导入旧版备份”。
3. 选择上一步完整备份的文件夹，避免选择仍在使用的旧账本目录。目标必须没有项目、材料商、流水、合同、节点或报价记录，附件目录也必须为空。
4. 导入先在临时目录复制并验证，检查支持的 schema、完整性、外键、附件及存在时的清单哈希，再切换账本；完成后核对主要记录、余额及附件。

该功能不合并账本，不覆盖已有业务。存在 WAL/SHM 的源目录会被拒绝；新备份有清单时必须通过文件校验，旧版没有清单的完整备份仍可导入。源备份不作原位修改。导入失败的准备或切换路径有清理、恢复处理，相应 Rust 测试和真实系统目录选择器流程均已通过，成品证据见 [备份导入验收](<../test-results/rust-dialogs/run-Oj3BOw/evidence.json>)。

本轮尚未承诺旧版可直接重新打开 Rust 写过的账本；回退时保留旧版安装和迁移前备份，恢复旧备份会丢失其后的新增记录。不要让两个版本同时打开同一个账本。Electron 的 `WORKBENCH_LEGACY_DATA` 和 `WORKBENCH_DISABLE_LEGACY_MIGRATION` 属于旧版自动迁移机制，不是 Rust 导入入口。

## 构建、运行与发布

构建需要 Windows x64、Node.js 24、pnpm 11、Rust/MSVC 和 Windows SDK。本机已验证独立 Rust **1.100.1**，工具链根目录默认 `F:\EngineeringWorkbench-Toolchain`，可用 `WORKBENCH_TOOLCHAIN_ROOT` 指定；也支持正常安装的开发工具链。[环境脚本](<../scripts/rust-environment.mjs>) 只为子进程配置环境，不修改系统 PATH 或注册表；[Cargo 配置](<../src-tauri/.cargo/config.toml>) 为 x64 MSVC 启用静态 CRT。

```powershell
pnpm install --frozen-lockfile
pnpm rust:check
pnpm rust:test
pnpm rust:core
pnpm test:rust:compat --exe 'F:\EngineeringWorkbench-Rust-Build\target\debug\workbench-core-cli.exe'
pnpm test
pnpm rust:build

# 本机独立工具链的 release EXE；使用独立的空账本目录
$env:WORKBENCH_DATA_DIR = 'F:\EngineeringWorkbench-Rust-Checks\manual-ledger'
& 'F:\EngineeringWorkbench-Rust-Build\target\release\engineering-workbench.exe'
```

`rust:build` 先检查前端类型并构建静态资源，再生成不带安装包的 release EXE。默认独立工具链的构建目录为 `F:\EngineeringWorkbench-Rust-Build\target`；普通系统工具链默认 `src-tauri/target`，均可用 `CARGO_TARGET_DIR` 覆盖。任务脚本从 `src-tauri` 执行 Cargo，以加载该目录的静态 CRT 配置；手动调用 Cargo 时也应从该目录执行。

```powershell
pnpm rust:dist        # 构建前端、release EXE 和 NSIS，然后发布
pnpm rust:publish     # 仅发布已有 EXE 和唯一 NSIS 安装包
```

[发布脚本](<../scripts/publish-rust.mjs>) 默认输出到 `F:\EngineeringWorkbench-Releases\2.0.0-beta.1-rust`，可用 `WORKBENCH_RUST_RELEASE_DIR` 指定新的目录。目标目录必须不存在，脚本拒绝覆盖已有 Electron 或 Rust 交付。它以新建文件方式复制字节到工作区外，生成中文安装包、包含 `portable.flag` 的 ZIP、使用说明、逐文件记录、SHA256 与发布清单。构建目录中的产物用于构建和测试，最终交付以验收报告中的外部发布文件为准。

| 交付形式 | 实际配置与使用 |
|---|---|
| NSIS | 当前用户安装、简体中文、独立 Beta 名称与标识；用户选择程序目录，账本另存在独立用户目录；本机目录选择、中文路径安装、启动及正常关闭均已通过，缺 WebView2 系统与完整升级/卸载矩阵未实测 |
| ZIP | 完整解压到可写目录，直接双击“工程工作台-Rust.exe”；保留 `portable.flag`，账本从 EXE 所在位置定位，避免在压缩包预览窗口运行 |
| WebView2 | NSIS 配置 `downloadBootstrapper`，缺少运行时时下载官方组件；ZIP 要求已有兼容运行时，本轮未提供内嵌的离线 WebView2 运行时 |

安装版缺少 WebView2 时需要网络，不能宣传为所有 Windows 电脑零依赖离线安装。已具备运行时的电脑可离线使用本地业务。x64 MSVC 构建启用 `crt-static`；[成品 DLL 检查](<../test-results/rust-release-review/desktop-dependents-20261205-1332.txt>) 未发现额外 VC Redistributable DLL，但仍有 Windows 系统 UCRT API-set 导入，也仍依赖 WebView2。首次建立 WebView2 配置、安装运行时与普通启动须分开统计。

Tauri 与 Electron 的安装注册机制不同；Beta 不作为旧正式版的原位升级，不自动卸载或覆盖旧版。旧版低完整性标签问题及隔离安装证据保留在 [Electron 验收记录](<VERIFICATION.md>)，不能用历史通过结果替代 Rust 安装实测，也不通过修改现有 ACL 或完整性标签来绕过问题。

## 成品验收方式与未覆盖矩阵

测试包含核心/桌面 Rust 逻辑、新旧后端完整响应对比，以及真实 Tauri 成品。实际 Native 自动化采用 **CDP + 自有进程 PID/创建时间/EXE 路径确认 + 真实 Tauri IPC**，见 [成品测试脚本](<../scripts/test-rust-desktop.mjs>)；原规划中的 tauri-driver / EdgeDriver 路线未采用。原生文件夹选择器另由 [目录选择器验收脚本](<../scripts/test-rust-dialogs.mjs>) 操作。便携验收不启用 CDP 或数据路径覆盖，通过自有窗口的只读 UIAutomation、离线核心 API 和附件哈希核对移动后的数据。

真实成品测试使用新建的英文/中文账本及 WebView2 配置，先核验 CDP 归属和 `desktop_info.dataDirectory`，再发出业务操作，保留截图、日志和 JSON 证据，只清理本次拥有的进程。仅同时设置隔离 `WORKBENCH_DATA_DIR` 和显式 `WORKBENCH_TEST_CDP_PORT` 时才为验收开启本地 CDP 端口，日常启动不需要测试变量。

```powershell
pnpm test:rust:desktop --exe 'F:\EngineeringWorkbench-Rust-Build\target\release\engineering-workbench.exe'
pnpm test:rust:dialogs --exe 'F:\EngineeringWorkbench-Rust-Build\target\release\engineering-workbench.exe' --today 2026-12-05
pnpm measure:desktop --exe 'F:\EngineeringWorkbench-Rust-Build\target\release\engineering-workbench.exe' --runtime tauri --output 'test-results/new-rust-measurement.json'
```

同机 [Rust 测量](<../test-results/rust-performance-final-v3.json>) 与 [Electron 测量](<../test-results/electron-performance-final.json>) 均完整通过，使用同一脚本与逐字一致的统计定义。Windows 10 x64、i5-10400、12 个逻辑处理器、约 32 GiB 内存；启动就绪时两版客户区均为 1360×860，空闲采样前统一为 1280×800。每版新建空账本与浏览器配置，首次运行后复用配置两次；首次运行连续空闲约 60 秒、61 个样本。首次新配置运行不等于清空了操作系统缓存。启动计时保留 CDP 连接、进程归属核验与 IPC 开销。

| 项目 | Electron 1.1.1 | Rust Beta | 结论 |
|---|---:|---:|---|
| 首次配置启动 | 1.599 秒 | 1.807 秒 | Rust 本轮约慢 0.208 秒 |
| 两次重复启动平均 | 1.247 秒 | 1.514 秒 | Rust 本轮约慢 0.266 秒；仍低于 2 秒目标 |
| 所属进程空闲 CPU 平均 | 0.0065% | 0.0606% | 均低于整机 1% 目标，不能宣称 Rust 的 CPU 有提升 |
| 私有工作集均值 | 149.15 MiB | 139.61 MiB | Rust 本轮低约 6.40% |
| 私有工作集采样峰值 | 157.35 MiB | 140.23 MiB | 定时采样峰值，非 ETW 绝对峰值 |
| 全部工作集均值 | 442.77 MiB | 443.34 MiB | 接近；共享页可能在进程间重复计数 |
| 空闲所属进程数 | 6 | 7 | 包含各自的浏览器子进程 |

CPU 为所属进程 kernel+user 增量之和，除以实际墙钟与 12 个逻辑处理器，再乘以 100%；私有工作集来自 Windows PDH `Working Set - Private`，不以 PrivateBytes 代替。计数器保留同名实例并与 PID 成对校验，全部 122 个样本均覆盖当时存活的已观测所属进程。每轮所有已观测所属进程均退出，根进程 exit 0，无强制结束。首次采样中的计数器问题、第二次测量的调试端口问题及失败输出保留，未混入最终结果。

前端同步完成路由分包、表单延迟加载、请求去重与缓存、独立消费者取消和报价搜索防抖。入口资源由约 372.21 kB / gzip 112.67 kB 减至 305.07 kB / gzip 98.40 kB；这是入口文件的体积变化，不是全部分包总量，也不能据此推导大账本查询速度。数据库保留索引与兼容口径；本轮没有大型账本吞吐或长表渲染基准，不宣称全面性能提升。

成品业务、备份、发布、安装与便携的逐项结果以 [验收记录](<RUST-BETA-ACCEPTANCE.md>) 为准。未覆盖缺少 WebView2 的干净系统、断网运行时下载、物理鼠标拖动、系统默认附件程序、运行中覆盖、完整升级/卸载矩阵和所有磁盘/权限故障。现有 WebView2 的本机成功不等于这些场景均通过。

参考：Tauri 官方 [进程模型](<https://v2.tauri.app/concept/process-model/>)、[Windows 安装分发](<https://v2.tauri.app/distribute/windows-installer/>) 和 [能力与权限](<https://v2.tauri.app/security/capabilities/>)。项目行为以实际源码、锁定依赖和对应版本的验收证据为准。
