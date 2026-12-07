# 实际验收记录

验收状态更新时间：2026 年 12 月 3 日，Asia/Shanghai。

项目根目录为 `F:\AI工程工作台`。本文将 1.1.1 当前验收与 1.1.0、1.0.0 历史记录分开；历史通过结果不代表 1.1.1 已通过。应用测试使用独立 `WORKBENCH_DATA_DIR` 并设置 `WORKBENCH_DISABLE_LEGACY_MIGRATION=1`；安装器实测使用隔离 appId/GUID 和安装目录，生产账本及正式安装不作测试目标。

## 1.1.1 当前验收（截至 2026 年 12 月 3 日）

| 检查 | 当前结果 |
| --- | --- |
| 工作区安装器直接安装 | 失败：工作区目录及其中 installer/Electron EXE 继承 `Mandatory Label\Low Mandatory Level:(NW)`；ZIP 与 NSIS 原生释放都遇到无法写入安装文件。工作区 installer PID 27520 的令牌 IL 为 4096，启动它的 Python IL 为 12288。 |
| 最终 NSIS 安装器 | 已发布：`F:\EngineeringWorkbench-Releases\1.1.1\工程工作台-1.1.1-x64.exe`，182,566,113 字节；SHA256 `1DC4B54D45D3277DBBAA247A41B1789C36A87F7ED7B1B0B154A5DF5341706329`，与 `.sha256` 及 `release-manifest.json` 相符。 |
| 最终发布安装器向导 | 通过检查：实际打开发布目录中的安装器，选择隔离目录后取消；向导启动 0.785 秒、CPU 0.547 秒。未对正式安装执行覆盖安装。见 `artifacts/installer-final-wizard.json`。 |
| clean 构建隔离安装 | 通过：同一 clean 构建使用独立 appId/GUID 和隔离目录实际安装，版本 `1.1.1.0`、52 个文件、退出码 0。此项验证使用隔离安装器副本，不表示把正式安装器安装到了生产 appId。见 `artifacts/installer-final-install.json`。 |
| 最终安装副本启动 | 通过：直接启动窗口用时 3.142 秒，health API 返回 200，主程序 exit 0，后台服务已停止。见 `artifacts/installer-final-startup.json`。 |
| 最终安装负载比较 | 通过：51 个负载文件、423,029,162 字节逐个 SHA256 一致，无差异；这是安装负载比较，不替代安装器文件自身的 SHA256。见 `artifacts/installer-payload-comparison.json`。 |
| 最终安装桌面回归 | 7 项通过，9.8 秒。 |
| 业务、浏览器与 TypeScript | 此前已通过：19 项核心检查、6 项浏览器回归，以及客户端、服务端、桌面 3 项 TypeScript 检查。 |
| 中文父目录安装/启动 | 通过：隔离安装到 `F:\EngineeringWorkbench-Installer-Verification\中文目录验收\engineering-workbench-desktop`，版本 `1.1.1.0`、52 个文件、安装退出码 0；直接启动窗口用时 2.903 秒，health API 返回 200，主程序 exit 0，后台服务已停止。见 `artifacts/installer-chinese-path.json` 与 `artifacts/installer-chinese-startup.json`。 |
| 运行中拦截/卸载 | 通过：运行中安装保护以 exit code 2 拒绝安装，未写入负载且现有安装目录不变；随后隔离卸载移除程序、两个 registry keys 和两个快捷方式，并保留隔离账本。见 `artifacts/installer-lifecycle.json`。 |
| 注册表感知启动器查找 | 通过查找验证：从隔离注册表读取 InstallLocation 并选中中文安装目录；测试 mock 了实际进程 spawn，未实际启动应用，也未尝试缓存复制。该结果仅证明注册表路径选择，不等同于启动器实际拉起应用的端到端验收。见 `artifacts/launcher-registry-verification.json`。 |
| 生产环境保护 | 通过：生产 registry 2 项与保护文件 5 项核对均未变化。见 `artifacts/installer-production-preservation.json`。 |
| 便携 ZIP | 通过：ZIP 全新解压后，51 个负载文件与安装版源文件逐个 SHA256 一致；实际运行包内 `Start-Workbench.cmd`，2.295 秒出现精确路径可见窗口，单个内部服务 health 返回 HTTP 200，数据库在便携目录 `data/workbench.sqlite`。关闭后主程序 exit 0，0.237 秒退出，后台及同路径应用进程全部停止。见 `artifacts/portable-verification.json`；最终 ZIP 字节数与 SHA256 以工作区外 `portable-manifest.json` 和 `.zip.sha256` 为准。 |

根因证据指向工作区完整性标签，而非中文父目录：先前将中文父目录作为 Electron 启动根因的断言已撤回。工作区 `F:\AI工程工作台` 的目录 SACL 与其中 installer/Electron EXE 继承低完整性标签；未修改任何既有 ACL 或标签。将安装器流式写入工作区外新建文件后，英文和中文父目录的隔离安装均通过；中文父目录安装后的直接启动也通过。

源码 `release/` 下的 EXE 可能继续继承该低完整性标签。正式交付应使用工作区外发布目录中的文件；`desktop:dist` 会在末尾自动调用 `desktop:publish`。1.1.1 最终安装器及其校验记录位于 `F:\EngineeringWorkbench-Releases\1.1.1`。正式发布安装器只做向导检查并取消；实际安装、负载比较、直接启动和生命周期验收均使用隔离 appId/GUID 与目录，避免覆盖现有正式安装或账本。

## 1.1.0 历史验收（2026 年 12 月 2 日）

该历史版本产物为 `release/工程工作台-1.1.0-x64.exe`。报价仅作为独立参考数据，所有业务测试均使用隔离账本。没有运行 1.1.0 安装器覆盖正式安装或写入正式数据；这些结果只适用于 1.1.0。

| 检查 | 历史实际结果 |
| --- | --- |
| 业务核心 | 19 项通过、0 失败，约 3.2 秒；包含报价 CRUD、查询/排序/分页、最新与完整历史、schema 1 升级、未来版本号保留、财务汇总不变 |
| 类型与构建 | 客户端、服务端及桌面 TypeScript 均通过；最终生产构建与 NSIS 打包退出码 0 |
| Chrome 界面 | 6 项通过，13.1 秒；包含材料商加载失败重试、保存中禁止关闭、保存失败保留并重试、组合筛选、价格非法范围、编辑时 Ctrl+N、历史请求 200 且无多余 query |
| 真实打包桌面 | 7 项通过，14.4 秒；从最终 win-unpacked 成品暂存至英文临时目录启动，包含原生窗口/快捷键、财务联动、备份与附件、重启持久化、旧数据迁移和材料报价 |
| 材料报价最小窗口 | 实际 1000×680 内容区，含高级筛选、规格查询与根页面无横向溢出断言；使用 setContentSize 避免 Windows 外框导致的尺寸偏差 |
| 版本与文件校验 | EXE FileVersion 1.1.0、ProductVersion 1.1.0.0；安装包 153752010 字节 |
| 源码审查 | 三项问题修复后定向复核结论 ship；源码检测输出 []。不等同于截图视觉签核 |

SHA256：`F5FA862E130DBCA79D4CB98FCC521CBE0598CB33C051664A16016098405B88C2`。

截图：`test-results/desktop/06-material-prices-minimum.png`。自动化确认元素可见、输入/查询/保存/重启行为及 DOM 溢出；图像视觉复核受当前视觉工具可用性限制，不能把截图已生成表述为人工或像素审核已通过。

1.1.0 测试期间的失败修正包括测试定位方式与尺寸控制：下拉框改用语义角色 combobox 定位，窗口用内容区尺寸控制。修正后完整重跑 6 项浏览器及 7 项桌面测试全部通过。未改动生产布局来迁就测试。

以下为 1.0.0 的历史验收记录，包括当时的实际安装和直接启动；不得将历史安装结果视为 1.1.1 验收。

## 1.0.0 历史验收：已通过的检查

| 检查 | 实际结果 |
| --- | --- |
| 业务核心 | 13 项金额、接口、跨模块联动及磁盘持久化测试通过 |
| 类型与构建 | 前端、后端、桌面 TypeScript 检查通过；后端、schema 和 Vite 生产构建通过 |
| Chrome 界面 | 5 项回归通过，7.8 秒；独立测试服务与数据 |
| 桌面后端 smoke test | 健康检查、WAL 迁移、附件复制、SQLite/附件备份、非法路径拒绝、优雅退出通过 |
| 打包成品 | Electron 45.5.0、独立 Node 24.21.0、SQLite，Windows x64；6 项原生验收全部通过，8.5 秒 |
| 最终 NSIS 安装包 | 构建退出码 0；真实静默安装退出码 0 |
| 安装后的程序 | 增加 Electron 原生窗口 isVisible 断言后，6 项原生验收全部通过，7.7 秒 |
| 直接原生启动 | 未使用 Playwright 启动，真实窗口显示“工作台 · 工程工作台”；单个内部服务健康检查 ok，关闭后正常退出 |
| Windows 快捷方式 | 桌面、开始菜单快捷方式均存在，目标为已安装 exe |
| 原有正式数据库 | 只读检查五个业务表均为 0 条，integrity_check 为 ok；未清空或导入示例 |
| Impeccable 源码检测 | 输出 [] |

最终安装包：`release/工程工作台-1.0.0-x64.exe`，153745530 字节。

SHA256：`9C094232BAA76523F263C29437EB623DA676A1CF484B788B10C440DCDB805BB9`。

安装位置：`%LOCALAPPDATA%\Programs\engineering-workbench-desktop\工程工作台.exe`。安装包为当前用户安装，不请求管理员权限，卸载保留业务数据。未配置发行者代码签名。

## 六项原生验收

同一组场景分别在打包目录和真实安装后的程序中通过：

1. 真实打包状态、安全桥接、renderer 无 Node、contextIsolation/sandbox、单窗口、随机回环端口及桌面工作区布局。
2. Electron 原生输入事件验证 Alt+数字、Ctrl+N、Ctrl+F、F1；最小窗口、帮助、快捷记账和对话框边界。等待目标页面就绪后发送快捷键，不以 CDP 键盘事件代替主进程输入链路。
3. 付款提醒预填、PNG 凭证上传、部分付款、修改和删除，核对节点、合同、材料商与项目余额联动。
4. 点击真实备份和打开目录按钮，检查 SQLite 完整性及附件；取消反馈、非法路径与附件系统打开。仅替换系统选择/打开对话框回调，备份本身真实执行。
5. 关闭窗口后内部服务停止，重新打开后项目、流水、凭证及汇总仍然存在。
6. 从旧 SQLite/WAL 与附件迁移；已有目标账本不会被旧数据覆盖。

测试隔离业务目录；Electron 默认 profile 可能产生正常的缓存文件，不等同于业务数据。测试结束关闭应用。原网页服务与原数据目录保留。

## 启动与打包说明

- 先前“Electron 在中文父目录会退出、必须安装到英文路径”的结论未经充分验证，现已撤回。当前工作区直接安装失败对应低完整性标签写入限制；1.1.1 中文父目录隔离安装与启动均已通过独立报告确认。
- `release/` 下的安装器和 Electron EXE 可能继承工作区低完整性标签；工作区构建产物不能直接当作最终交付。发布脚本应流式创建工作区外发布文件，且不修改已有 ACL 或标签。
- 1.0.0 历史构建曾因漏带 `resources/runtime/node_modules` 导致 better-sqlite3 无法加载；之后的构建显式复制 native 依赖。该历史问题及修复不代替 1.1.1 最终包验收。
- SQLite 与捆绑 Node 使用相同 ABI；Electron 不直接加载 Node 24 的 SQLite 原生模块。

## 业务和界面覆盖

业务测试覆盖 CRUD、关联删除、真实日期、整数分金额、最多两位小数、安全范围、部分支付、结清、退款、跨节点修改、删除重算、超付拒绝、合同归属锁定、提醒边界、分页汇总、持久化和上传签名/类型/大小/路径校验。示例导入只能显式执行且拒绝非空账本。

Chrome 回归覆盖首页三块业务区、提醒预填、上传凭证与记账闭环、财务筛选、项目账本、唯一导航选中状态、1000×680 无横向溢出，以及项目/材料商/合同/节点的界面维护。

## 界面截图与检查范围

- [真实桌面首页](../test-results/desktop/01-home.png)
- [真实最小桌面窗口](../test-results/desktop/02-minimum-window.png)
- [浏览器首页](../test-results/home-desktop.png)
- [财务筛选](../test-results/finance-desktop.png)
- [合同与节点](../test-results/contract-desktop.png)
- [材料商详情](../test-results/supplier-desktop.png)

截图来自实际运行。当前模型不支持图像输入，Modlens 也未配置视觉提供方，因此未完成图像视觉复核；布局结论来自实际 DOM 尺寸、位置、溢出和交互断言，不将截图生成本身计为视觉审核。

## 数据与范围

默认账本为 `%APPDATA%\EngineeringWorkbench\data\workbench.sqlite`，附件为同级 uploads；首次迁移仅对空目录执行，通过 SQLite backup 包含已提交 WAL。现有账本不覆盖。可手动选择文件夹备份数据库与附件。

此版本为单用户本机应用，不含多人权限、审批、税务发票、银行对账、OCR、自动更新或定时备份。每条合同一个扫描件，每条流水一张凭证；替换附件引用后暂不自动删除旧文件。

使用与恢复见 [README](../README.md)，接口见 [API](API.md)，运行层见 [桌面架构](DESKTOP-ARCHITECTURE.md)。

## 源码启动入口历史排障记录

旧记录称根目录启动脚本优先启动已安装成品；免安装缓存创建曾报 EPERM。对应诊断未修改 ACL 或完整性标签，报告见 `artifacts/acl-recovery/acl-report-6d0d99a9499142f39a572e41a743b3df.jsonl`。该记录不代表 1.1.1 的安装器、快捷方式、运行中拦截或卸载验收通过；当前状态以本节 1.1.1 表格为准。
