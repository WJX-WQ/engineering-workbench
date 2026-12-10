# 工程工作台 · Windows 桌面版

面向工程公司日常记账、合同节点和材料商往来的单用户桌面程序。包含工作台、财务记账、项目账本、合同管理、材料商、项目管理，以及本地数据与备份。

## 技术主线（2026-12-07）

后续开发、缺陷修复、性能优化和打包发布以 **Rust/Tauri** 为主线，沿用现有 React/TypeScript 界面。新功能直接落到 Rust 版本，不再同步开发或发布 Electron 版本。Electron 相关代码、说明及旧发布物保留为历史参考和数据迁移依据；Node/pnpm 继续用于前端构建、开发工具与必要的兼容验证。

当前 Rust/Tauri 源码版本为 **2.0.0-beta.10**，新增版本显示与 GitHub 在线更新。功能与验证边界见 [beta.10 说明](<docs/releases/2.0.0-beta.10.md>)；前一轮 SQLite、上传线程与缓存优化保留在 [beta.9 说明](<docs/releases/2.0.0-beta.9.md>)。开发及交付默认使用 `pnpm rust:build` / `pnpm rust:dist`，协作约定见 [AGENTS.md](<AGENTS.md>)。下文 beta.1、beta.8 与 Electron 内容为既有历史验收记录。

## beta.10 版本与在线更新

在“数据与备份”中查看当前版本、打开 [GitHub 仓库](<https://github.com/WJX-WQ/engineering-workbench>) 和手动检查更新。Beta 更新从 GitHub Releases 列表发现，包含预发布版本。安装版在用户确认后下载对应的 Windows x64 安装器，校验包签名及签名绑定版本，退出并启动安装；更新前先创建完整备份并保存当前编辑内容。便携版打开对应版本的便携 ZIP 下载地址，完全退出后解压更新并保留原有 `data`。beta.9 及更早版本需要手动安装 beta.10 一次，之后才有该入口。若更新过程提示需要重启，请重新打开程序后再继续记账。

安装版与便携版当前都把账本和附件保存在 **EXE 同目录的 `data` 文件夹**。安装版首次启动可校验并复制旧 Rust Beta 独立目录的数据，保留迁移源；冲突或校验失败时停止。它不会自动迁移 Electron 正式版账本。当前目录规则如下，下文 beta.1 表格仅记录历史行为：

| 当前运行方式 | 账本与附件 | WebView2 缓存 |
|---|---|---|
| Rust 安装版 / 无便携标记的 EXE | EXE 同目录的 `data` | `%LOCALAPPDATA%\EngineeringWorkbenchRustBeta\WebView2` |
| Rust ZIP，EXE 同目录有 `portable.flag` | EXE 同目录的 `data` | EXE 同目录的 `webview2-cache` |
| 隔离测试，设置绝对路径 `WORKBENCH_DATA_DIR` | 指定的新建独立目录 | 该目录的同级 `.<目录名>-webview2-cache` |

更新包使用 Tauri 版本绑定签名；该签名与 Windows Authenticode 代码签名不同。构建所需的环境密钥、英文 GitHub 资产、`latest.json`、校验与发布步骤见 [Rust 更新与发布](<docs/RUST-UPDATES.md>)。构建和上传步骤本身不代表在线安装流程已经完成验收。

## beta.8 新功能（2026-12-08）

`2.0.0-beta.8` 新增三个入口：**材料商详情 → 材料商对账单**（按日期、项目核对并导出 Excel）、**财务记账 → 流水回收站**（查看原内容并恢复）、**数据与备份 → 自动本地备份**。自动备份默认关闭，仅在程序运行时执行；可选每天或间隔 1–168 小时，保留最近 1–100 份校验通过的本账本自动副本。

升级前先用旧版完整备份：本版升级至 **schema 4**，旧版不能读取升级后的账本；回收站不追溯旧版本已删除流水。119 项 Rust 测试、119 项新旧接口对比、5 组 XLSX 及实际 UI 导出的独立校验、16 项新功能桌面验收、最终便携包的 23 项原功能和 10 项原生备份/导入检查，以及中文目录整体移动验收均已通过。安装包和便携 ZIP 已生成并核对 SHA-256，入口、成品链接和验证边界见 [beta.8 发布说明](<docs/releases/2.0.0-beta.8.md>)，测试摘要见 [beta.8 验收记录](<docs/releases/2.0.0-beta.8-verification.json>)。全部运行测试使用新建隔离账本，保留用户已有安装与真实数据。

## 材料商查询优化（2026-12-07，beta.7）

材料商余额汇总已改为批量逐行读取，400 家材料商的列表读取由 801 次降为 3 次。同机隔离大账本中，完整列表中位数由 4,837.09 ms 降至 54.94 ms，首页由 4,989.43 ms 降至 118.21 ms；完整响应一致。测试范围、复现方法及限制见 [Rust 材料商汇总优化记录](<docs/RUST-SUPPLIER-OPTIMIZATION.md>)。这些结果针对核心查询，不代表桌面启动或渲染耗时。

## Rust Beta 历史验收记录（2026-12-05，beta.1）

Rust/Tauri `2.0.0-beta.1` 已完成本机隔离验收并生成安装包与便携 ZIP。采用 Tauri 2 + Rust + 现有 React/Tailwind 界面，业务由独立 [workbench-core](<src-tauri/crates/workbench-core/README.md>) 执行，桌面层通过受控 IPC 和专用数据库线程访问 bundled SQLite。打包后的应用不携带 Node、Electron、Express 或 better-sqlite3 运行时；开发构建与新旧兼容测试仍使用 Node/pnpm。Windows 10/11 x64 成品需要 Microsoft Edge WebView2 Runtime：安装版配置为缺少时下载官方运行时，ZIP 需要电脑已安装运行时。

已通过 **114 个 Node/Rust 完整请求响应对比、21 项 Rust 测试（9 项桌面层 + 12 项核心层）和 41 项 Node 测试**。兼容对比仅归一化 `created_at` / `updated_at`，包含成功及错误响应，见 [兼容报告](<test-results/rust-compat/run-COg5XH/report.json>)。真实 Tauri EXE 另已通过 [23 项中英文路径桌面验收](<test-results/rust-desktop/run-s90kHV/evidence.json>) 和 [10 项原生备份导入验收](<test-results/rust-dialogs/run-Oj3BOw/evidence.json>)，覆盖真实 IPC、附件预览、窗口控制、快捷键、重启持久化及 Windows 文件夹选择器。同机性能对比已完成，原始数据与统计定义见 [成品验收记录](<docs/RUST-BETA-ACCEPTANCE.md>)。

| 同机指标 | Electron 1.1.1 | Rust Beta |
|---|---:|---:|
| 首次新配置启动 | 1.599 秒 | 1.807 秒 |
| 两次重复启动平均 | 1.247 秒 | 1.514 秒 |
| 空闲私有工作集平均 | 149.15 MiB | 139.61 MiB |
| 所属进程空闲 CPU 平均（整机占比） | 0.0065% | 0.0606% |

本机结果为私有驻留内存减少约 **6.4%**，启动速度没有提升。两版均在新建空账本上测三次启动，首次约 60 秒空闲采样；启动就绪窗口为 1360×860，空闲前统一到 1280×800，CPU/内存统计整个所属进程族。首次新配置不等同操作系统冷缓存启动，计时包含测试连接和归属检查开销。本轮未测大型账本吞吐，不能据此宣称查询、记账或长表渲染全面提速。前端已同步完成路由分包、延迟加载、请求去重与缓存、取消和搜索防抖；入口脚本由约 372.21 kB / gzip 112.67 kB 减至 305.07 kB / gzip 98.40 kB，这不是全部分包的总大小。

本机已完成以下版本化发布物的安装与便携验收，文件字节数与 SHA256 均匹配 [发布清单](<F:/EngineeringWorkbench-Releases/2.0.0-beta.1-rust/release-manifest.json>)；发布脚本拒绝覆盖现有目录。[完整中文路径安装](<test-results/rust-installer/install-final-v3.json>)、[安装成品 12 项桌面检查](<test-results/rust-installed-desktop/run-1hFTzb/evidence.json>) 和 [便携中文目录整体移动](<test-results/rust-portable-final/run-GFZ71e/evidence.json>) 均通过。正式版六个受保护文件和两个安装注册项的 [最终只读比较](<test-results/rust-production-protection/after-final.json>) 均未变化。表中 1 MiB = 1,048,576 字节，MiB 保留四位小数；SHA256 链接打开对应校验文件。

| Rust Beta 发布物 | 字节数 | MiB | SHA256 |
|---|---:|---:|---|
| [Windows x64 安装包](<F:/EngineeringWorkbench-Releases/2.0.0-beta.1-rust/工程工作台-Rust-2.0.0-beta.1-x64-setup.exe>) | 3,213,362 | 3.0645 | [A7B23DC742E48B1314AF9B21F8095A772DD69B0F65B898C25B4AA8F7EBBDB941](<F:/EngineeringWorkbench-Releases/2.0.0-beta.1-rust/工程工作台-Rust-2.0.0-beta.1-x64-setup.exe.sha256>) |
| [Windows x64 便携 ZIP](<F:/EngineeringWorkbench-Releases/2.0.0-beta.1-rust/工程工作台-Rust-2.0.0-beta.1-x64-免安装.zip>) | 4,285,572 | 4.0870 | [2EB61BC5E9354DA71BA64197AC54B5E8D9D9E28859A8AEEDB987D1E7BDD5FDDB](<F:/EngineeringWorkbench-Releases/2.0.0-beta.1-rust/工程工作台-Rust-2.0.0-beta.1-x64-免安装.zip.sha256>) |

ZIP 内程序与便携标记的字节数、SHA256 另见 [便携文件清单](<F:/EngineeringWorkbench-Releases/2.0.0-beta.1-rust/portable/portable-manifest.json>)。

以下路径表保留 **beta.1 历史验收时**的布局；当前版本路径以上方“beta.10 版本与在线更新”为准。Rust Beta 使用独立标识 `cn.engineering.workbench.rust.beta`，不会自动读取、移动或覆盖 Electron 正式版账本：

| 运行方式 | 账本与附件 | WebView2 缓存 |
|---|---|---|
| Rust 安装版 / 无便携标记的 EXE | `%APPDATA%\EngineeringWorkbenchRustBeta\data` | `%APPDATA%\EngineeringWorkbenchRustBeta\WebView2` |
| Rust ZIP，EXE 同目录有 `portable.flag` | EXE 同目录的 `data` | EXE 同目录的 `webview2-cache` |
| 隔离测试，设置绝对路径 `WORKBENCH_DATA_DIR` | 指定的新建独立目录 | 该目录的同级 `.<目录名>-webview2-cache` |

Rust ZIP 完整解压到可写目录后，请保留包内 [portable.flag](<F:/EngineeringWorkbench-Releases/2.0.0-beta.1-rust/portable/portable.flag>)，再双击包内主程序；移动前先完全退出，再整体复制文件夹。不要选择旧版正式数据目录或源码旧 `data` 作为 Rust 数据目录，程序也会拒绝这些位置。Rust 的“数据与备份 → 立即备份”生成数据库、附件和带 SHA256 的备份清单；导入旧数据请先在旧版执行“立即备份”，保留完整数据库与附件，在 Rust 的“数据与备份”选择“导入旧版备份”。**目标 Rust 账本必须没有任何业务记录，附件目录也必须为空**；导入不会合并或覆盖已有业务。旧版备份没有校验清单也可导入；Rust 新备份的清单应一并保留。WebView2 缓存不属于业务备份。

Rust 构建环境为 Windows x64、Node.js 24、pnpm 11、Rust/MSVC 与 Windows SDK；本机已使用独立 Rust **1.100.1** 工具链，并在 x64 MSVC 配置启用 `crt-static`。成品 [DLL 导入检查](<test-results/rust-release-review/desktop-dependents-20261205-1332.txt>) 未发现额外 Visual C++ Redistributable DLL，但仍依赖 Windows 10/11 系统 UCRT API-set，不能称为完全没有 C 运行库依赖。独立工具链由 [构建环境脚本](<scripts/rust-environment.mjs>) 选择，不修改系统 PATH 或注册表；也可使用系统开发工具链。

```powershell
pnpm install --frozen-lockfile
pnpm rust:check       # Rust workspace 与测试代码检查
pnpm rust:test        # Rust 核心和桌面层测试
pnpm rust:core        # 构建业务兼容测试 CLI
pnpm test:rust:compat --exe 'F:\EngineeringWorkbench-Rust-Build\target\debug\workbench-core-cli.exe'
pnpm rust:build       # 前端类型检查、静态资源与 release EXE，不生成安装包

# 本机独立工具链的运行示例；必须使用独立账本
$env:WORKBENCH_DATA_DIR = 'F:\EngineeringWorkbench-Rust-Checks\manual-ledger'
& 'F:\EngineeringWorkbench-Rust-Build\target\release\engineering-workbench.exe'

pnpm rust:dist        # 构建 NSIS 并签名，生成安装包、ZIP、SHA256 与 GitHub 更新资产
pnpm rust:publish     # 整理已有 EXE、已签名 NSIS；目标发布目录必须不存在
```

上述命令中的 EXE 路径为本机独立工具链默认值。普通工具链默认输出到 `src-tauri/target`，可用 `CARGO_TARGET_DIR` 指定。Rust 发布目录按当前配置版本生成，beta.10 默认为 `F:\EngineeringWorkbench-Releases\2.0.0-beta.10-rust`，可用 `WORKBENCH_RUST_RELEASE_DIR` 指定新的目录；发布脚本拒绝覆盖已存在目录。`rust:dist` 需要更新签名环境与当前版本发布说明，详见 [Rust 更新与发布](<docs/RUST-UPDATES.md>)。构建与发布命令不等于已完成成品验收。实际架构、备份导入规则、验证方式与未覆盖矩阵见 [Rust 迁移实施记录](<docs/RUST-MIGRATION-PLAN.md>)。

## Electron 1.1.1 已交付桌面程序

1.1.1 NSIS 安装版发布文件：`F:\EngineeringWorkbench-Releases\1.1.1\工程工作台-1.1.1-x64.exe`（182,566,113 字节，SHA256 `1DC4B54D45D3277DBBAA247A41B1789C36A87F7ED7B1B0B154A5DF5341706329`）。同目录提供 `.sha256` 与 `release-manifest.json`。源码工作区 `release/` 中的 EXE 可能继承低完整性标签，应从工作区外发布目录取得交付文件。

最终发布安装器已打开安装向导、选择隔离目录并取消，未覆盖正式安装。相同 clean 构建的隔离 appId 安装副本已完成安装、启动、运行中拦截及卸载回归；中文父目录安装和启动也已实测通过。安装数据与程序目录相互独立；隔离卸载保留账本。

免安装版：`F:\EngineeringWorkbench-Releases\1.1.1\工程工作台-1.1.1-x64-免安装.zip`。完整解压到您选定的文件夹，再双击包内 `Start-Workbench.cmd`；不要直接在压缩包内运行或绕过启动脚本。启动、健康检查、便携数据库和正常退出均已实测通过。账本与附件保存在解压目录的 `data` 内，关闭后可随整个目录一起移动；手动备份需另行保管。本版不自动读取安装版账本，如需迁移，先备份并完整退出两版，再按下方“恢复备份”说明恢复到便携 `data` 目录。同目录的 `.zip.sha256` 与 `portable-manifest.json` 提供校验记录。

安装向导允许选择程序目录，支持中文父目录。账本与附件保存在独立用户数据目录 `%APPDATA%\EngineeringWorkbench\data\`。安装完成后可从快捷方式或安装目录启动；关闭窗口时内部服务退出。内部服务只绑定 `127.0.0.1` 的随机端口。

当前为 Windows x64 本地构建，未配置发行者代码签名；正式对外发布前可接入签名证书。安装包不请求管理员权限。

## 首次录入与常用操作

首次使用不会自动混入示例数据。推荐顺序：

1. 在“项目管理”新建工程项目。
2. 在“材料商”录入名称、供应品类与联系方式。
3. 创建合同，选择项目/材料商，录入收款或付款节点。
4. 从工作台提醒或合同节点进入记账，核对预填的项目、合同、节点和剩余金额。
5. 在合同详情、材料商详情和项目账本核对余额；修改或删除流水后自动重算。

附件按钮使用系统默认图片查看器/PDF 阅读器打开本地文件。快捷键：

| 快捷键 | 动作 |
|---|---|
| Ctrl+N | 当前模块新建 |
| Ctrl+F | 聚焦当前搜索/筛选 |
| Ctrl+R | 刷新当前数据 |
| Alt+1..6 | 工作台、财务记账、项目账本、合同、材料商、项目 |
| F1 | 使用帮助 |
| Escape | 关闭允许取消的对话框 |

左侧固定模块栏、上方可拖动标题栏与 Windows 原生窗口按钮、中央台账工作区、底部状态栏。默认窗口 1360×860，最小窗口 1000×680；长表格和表单在工作区内部滚动。

## 材料价格目录（1.1.0）

从首页“查材料价格”，或“材料商 → 材料价格目录”进入；材料商详情的“查看报价”会按该材料商筛选。

- 新建报价：填写材料商、材料名称、规格、品牌、类别、计价单位、单价、报价日期及备注。税价口径可选“含税 / 未税 / 未注明”。价格按元输入，最多两位小数。
- 综合搜索：按材料、规格、品牌、备注、材料商或联系人检索；可叠加材料商、报价日期、价格范围和税价筛选。高级筛选中的类别、规格、品牌、单位为精确匹配。
- 比价：支持报价日期、单价升序/降序、材料名称排序。“每组只看最新报价”先按相同材料商、名称、规格、品牌、单位、税价口径确定最新一条，再应用日期和价格过滤。
- 历史：点每条报价的“历史”查看同一材料商、材料、规格、品牌、单位及税价口径的历次记录。价格变动应新增报价保留旧价；“编辑”用于纠正记录，“删除”需确认。
- 报价仅用于查询与参考，不创建财务流水，不改变合同金额、已付款或应付余额；有报价的材料商无法直接删除。

## Electron 数据目录、旧数据迁移与备份

Electron 正式桌面账本默认保存于：

```text
%APPDATA%\EngineeringWorkbench\data\
  workbench.sqlite
  uploads\
```

在“数据与备份”可查看实际路径、打开目录、选择文件夹立即备份。备份通过 SQLite 在线备份接口生成完整数据库，并复制附件到独立时间戳文件夹；不会把备份写入正在使用的数据目录内部。取消目录选择不产生成功提示。

Electron 构建会记录原网页版本的 `data/` 路径。首次启动且目标数据目录为空时，发现原账本才迁移数据库与附件；原文件保留，已有桌面账本不覆盖。迁移数据库使用 SQLite 备份接口，包含 WAL 中已提交的数据。Rust Beta 不执行这项自动迁移，使用上文的完整备份显式导入。

Electron 恢复备份：先完整退出桌面程序，把当前数据目录另外留存，然后将选定备份文件夹中的 `workbench.sqlite` 和 `uploads/` 恢复到上述数据目录。不要合并不同时间点的数据库和附件，也不要在运行中手工替换 SQLite 文件。Electron 提供手动备份，不含定时备份或自动恢复向导；Rust 的“导入旧版备份”另要求目标账本与附件为空。

## 业务口径

所有金额在数据库与 API 中使用整数分，界面以元输入/显示。前后端验证正金额、最多两位小数、真实日期与关联归属。超过安全整数上限的汇总明确报错。

- 关联合同的收入/支出自动计入合同已收/已付，详情展示真实关联流水。
- 材料商支出计入已付，收入作为退款冲减；合同与材料商同时关联只计一次。
- 关联采购合同时同步项目并带入材料商；付款节点支持部分支付，拒绝超额和方向不一致的记账。
- 节点结清状态、实际日期由真实流水派生；修改、删除流水后重新计算节点、合同、材料商和工作台。
- 工作台提醒覆盖 30 天内到期合同、7 天内待付款（含逾期）、待收款（含逾期）。业务日期默认 Asia/Shanghai。
- 材料商累计采购为关联采购合同合计，净支出为已付，差额为应付；负余额显示预付。合同终止不自动冲销金额，结算变化需明确修改合同金额。

附件单文件最多 10 MB。凭证支持 PNG/JPEG/WebP，合同另支持 PDF；检验扩展名、MIME、文件头和上传引用。未引用文件暂不自动清理，避免误删历史凭证。桌面附件打开只接受服务生成的安全文件名。

## Electron 从源码开发与打包

构建环境：Windows x64、Node.js 24、pnpm 11。SQLite 原生模块与捆绑 Node 需同 ABI。首次安装/打包需要网络下载依赖、Electron 和安装器工具；成品日常使用可离线。

```powershell
pnpm install --frozen-lockfile
pnpm desktop:dev       # 构建后启动开发态桌面窗口
pnpm desktop:pack      # 生成 release/win-unpacked 桌面程序
pnpm desktop:dist      # 生成当前用户 NSIS 安装包，并在末尾发布到工作区外
pnpm desktop:publish   # 将已生成安装包发布到工作区外
```

发布目录默认是与源码盘符相同的 `EngineeringWorkbench-Releases\1.1.1`，可用 `WORKBENCH_RELEASE_DIR` 覆盖，但不能设在源码工作区内。安装版的版本、字节数和 SHA256 见本节开头及 [实际验收记录](docs/VERIFICATION.md)；免安装 ZIP 的最终字节数和 SHA256 见发布目录的 `portable-manifest.json` 与 `.zip.sha256`。

当前 Windows 环境也可使用原生 cmd 脚本，它先查找 PATH，再尝试本机 DSH 提供的 Node/pnpm，不修改系统执行策略：

```powershell
.\workbench.cmd -Task install
.\workbench.cmd -Task desktop:dev
.\workbench.cmd -Task desktop:pack
.\workbench.cmd -Task desktop:dist
```

`workbench.cmd` 无参数默认执行 `desktop:start`，使用已有构建。`启动工程工作台.cmd` 优先启动已安装成品，不依赖额外安装开发环境。未安装时的缓存启动属于开发/排障路径，本机尚未完成验收。

源码构成：Electron 主进程/preload 用 esbuild 编译；独立 Node 运行 Express/SQLite，保持 Node 原生模块 ABI；React/Tailwind 本地静态资源随应用打包。主窗口启用 contextIsolation/sandbox 并关闭 renderer Node，IPC 校验来源和附件路径。

## Electron 验证

```powershell
pnpm typecheck       # 服务端、客户端与 Electron 桌面 TypeScript
pnpm verify          # 类型、单元/API/持久化测试、生产构建
pnpm test:e2e        # Chrome 业务和界面回归
pnpm desktop:pack
pnpm test:desktop    # 实际免安装 exe 的窗口、IPC、业务、备份、重启、迁移
pnpm verify:desktop  # 核心验证 + 桌面类型 + 打包 + 桌面回归
```

桌面测试默认启动 `release/win-unpacked/工程工作台.exe`，可用 `DESKTOP_EXECUTABLE` 指定其他成品路径。所有应用测试使用 `WORKBENCH_DATA_DIR` 隔离数据并设置 `WORKBENCH_DISABLE_LEGACY_MIGRATION=1`；截图及失败产物在 `test-results/`。`release/` 中的程序用于构建和测试，可能带有工作区继承的低完整性标签，不作为对外交付文件。

| 桌面环境变量 | 作用 |
|---|---|
| WORKBENCH_DATA_DIR | 指定独立数据目录；主要用于验收/测试 |
| WORKBENCH_LEGACY_DATA | 指定首次迁移来源目录 |
| WORKBENCH_DISABLE_LEGACY_MIGRATION=1 | 禁用首次迁移，保证测试隔离 |
| BUSINESS_TIME_ZONE | 默认 Asia/Shanghai |

保留 `pnpm dev` / `pnpm build` / `pnpm start` 供底层 Web/API 开发调试；该模式默认使用项目内 `data/`，与正式桌面用户数据目录不同。`pnpm seed` 仅面向此开发账本，拒绝非空业务库；不用于桌面正式账本。

Electron 1.1.1 安装版的最终发布信息、隔离安装/启动、中文路径、运行中拦截与卸载回归均已记录；便携 ZIP 的解压负载、实际启动、健康检查、便携数据库和正常退出也已通过，详见 [Electron 实际验收记录](<docs/VERIFICATION.md>)。这些历史结果不替代 Rust Beta 的成品验收。

## 设计与接口资料

- [桌面界面规范](DESIGN.md) 与 [实施方案](docs/UI-PLAN.md)
- [桌面运行与打包架构](docs/DESKTOP-ARCHITECTURE.md)
- [数据库 schema](server/src/schema.sql)
- [API 清单、校验与业务口径](docs/API.md)
- [按模块列出的代码路径](docs/SOURCE-MAP.md)
- [实际验收记录](docs/VERIFICATION.md)

当前范围为本机单用户管理。暂不含多人权限、云同步、银行对账、发票税务、合同审批、附件 OCR；每份合同支持一个扫描件，每条流水支持一张凭证，可替换上传。Rust beta.10 提供用户确认的 GitHub 更新入口，操作与发布要求见 [Rust 更新与发布](<docs/RUST-UPDATES.md>)。
