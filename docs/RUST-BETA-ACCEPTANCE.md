# 工程工作台 Rust Beta 成品验收记录

验收日期：2026-12-05（Asia/Shanghai）。版本 `2.0.0-beta.1`，标识 `cn.engineering.workbench.rust.beta`。本轮业务兼容、真实桌面、原生备份导入、同机性能、发布安装包及便携移动验收均已完成。本文列出实际证据和仍未覆盖的场景。

## 已验证的成品与业务

当前 EXE 为独立工具链生成的 Windows x64 release，13,209,600 字节，SHA256 `F9081473CA45076BE1DC94FBCCEF832BE31964543F8F211EB332FD3CB1436828`。

| 验证范围 | 实际结果与证据 |
|---|---|
| 新旧业务兼容 | [114/114 完整响应对比通过](<../test-results/rust-compat/run-COg5XH/report.json>)；真正执行 Node 与 Rust 核心，仅归一化创建/更新时间 |
| 逻辑回归 | 21 项 Rust 测试（9 项桌面层、12 项核心层），41 项 Node 测试、前后端类型检查及构建通过 |
| 真实桌面 | [23 项通过](<../test-results/rust-desktop/run-s90kHV/evidence.json>)；中英文账本路径各启动两次，真实 IPC、全部业务模块、账务回算、拒绝写入回滚、独立报价、二进制上传及图片资源协议 |
| 窗口与交互 | 同一桌面记录验证实际 HWND 最小化、最大化与还原，Alt+6、Ctrl+N、F1、Ctrl+R；刷新提示出现且 `performance.timeOrigin` 不变 |
| UI 与持久化 | 页面实际完成提醒付款、上传、编辑、删除、附件预览、报价历史与延迟加载路由；正常关闭后重启核对账务与报价完全一致 |
| 原生备份导入 | [10 项通过](<../test-results/rust-dialogs/run-Oj3BOw/evidence.json>)；真正使用 Windows 文件夹选择器完成备份/导入/取消和非空账本拒绝 |
| 备份内容 | 六张表各一条关联业务及两份中文名图片；备份清单 SHA256、SQLite 完整性/外键、schema 2、DELETE journal、导入后全部记录及附件字节均匹配；导入实际重载页面 |
| 关闭与清理 | 上述成功成品运行根进程均正常退出 0；所有已观测所属进程退出，成功运行没有强制结束进程 |
| 系统依赖 | [DLL 导入证据](<../test-results/rust-release-review/desktop-dependents-20261205-1332.txt>)：无额外 VC Redistributable DLL，仍依赖系统 UCRT API-set 与外置 WebView2 |

Rust 业务层保留整数分、节点与余额回算、事务、报价不入账等规则。核心测试还覆盖 schema 1 升级、未来 schema 拒绝、损坏数值与原 Zod 的 73 个校验样例。备份故障与切换失败恢复由 Rust 测试覆盖，不能据此宣称已经模拟所有操作系统故障。

## 性能实测

已完成同机顺序实测，先运行 Rust Beta，再运行 Electron 1.1.1，两个应用没有并行运行。最终通过证据为 [Rust 第三轮](<../test-results/rust-performance-final-v3.json>) 与 [Electron 对照](<../test-results/electron-performance-final.json>)；两版使用同一份 [测量脚本](<../scripts/measure-desktop.mjs>)，报告中的 `methodology` 完全一致。机器为 Intel Core i5-10400（6 核、12 逻辑处理器）、约 31.94 GiB 可见物理内存、Windows 10 x64 build 19045；就绪时两版原生客户区均为 1360×860，空闲采样前统一为 1280×800。

每版首次使用新建的隔离空账本和浏览器配置，随后两次复用同一配置启动；首次启动后连续空闲约 60 秒，目标约 1 Hz，每版实际各 61 个样本。首次新配置启动不等于操作系统冷缓存启动：未清空或控制操作系统缓存。下表内存单位为 MiB（1 MiB = 1,048,576 字节），CPU 百分比以整机 12 个逻辑处理器为 100%。

| 指标 | Rust Beta | Electron 1.1.1 |
|---|---:|---:|
| 首次新配置观测就绪 | 1.807 秒 | 1.599 秒 |
| 第一次复用配置观测就绪 | 1.592 秒 | 1.252 秒 |
| 第二次复用配置观测就绪 | 1.435 秒 | 1.243 秒 |
| 两次复用配置启动平均 | 1.514 秒 | 1.247 秒 |
| 空闲采样实际时长 | 60.136 秒 | 60.111 秒 |
| 空闲 CPU 平均 / 最高采样区间 | 0.0606% / 0.9218% | 0.0065% / 0.1304% |
| 私有工作集平均 / 采样峰值 | 139.61 / 140.23 MiB | 149.15 / 157.35 MiB |
| 工作集平均 / 采样峰值 | 443.34 / 447.89 MiB | 442.77 / 450.41 MiB |
| 空闲所属进程数（平均 / 采样峰值） | 7 / 7 | 6 / 6 |

按未舍入值、以 Electron 为基准计算，本次 Rust 私有工作集平均少 9.54 MiB（6.40%），采样峰值少 17.125 MiB（10.88%）；总工作集平均高 0.13%。观测首启时间长 13.01%，两次复用配置启动的平均时间长 21.35%，空闲 CPU 平均高 0.0541 个百分点。这组样本显示私有驻留内存降低，同时观测启动时间与空闲 CPU 更高。

统计范围为应用整个所属进程族：Rust 主进程及 WebView2 后代，Electron 主进程及全部所属后代；归属通过父 PID、精确创建时间和保留的原生进程句柄校验。CPU 为进程族 kernel + user 时间增量除以实际墙钟时长及 12 个逻辑处理器，再乘以 100%。私有工作集采用 Windows PDH `Working Set - Private` 驻留私有内存，与同一查询的 `ID Process` 数组逐行校验配对，保留同名实例，不用 PrivateBytes 或 PrivateUsage 提交内存替代。工作集合计 `GetProcessMemoryInfo.WorkingSetSize`，其中共享页可能被多个进程重复计入。内存与进程数均值按实际采样时间做梯形加权，峰值为同一时刻采样的进程族合计；CPU 峰值为最高采样区间。

启动从创建 EXE 进程前的单调时钟计时，到“工作台”“快捷记账”标题可见、桌面信息与健康 IPC/API 成功、所属原生窗口可见为止，包含 CDP 发现、连接和进程/TCP 归属检查开销，报告保留 `stagesSeconds`，没有扣减 instrumentation 时间。持久 PowerShell helper 在启动计时前初始化，helper、Node 与 Playwright 运行器不计入应用进程族，但其对系统调度的影响没有扣除。每次启动前确认固定调试端口空闲，连接后用原生 IPv4/IPv6 TCP 表核对新进程族所有权。

两版全部样本均通过 PDH 实例顺序和 live owned PID 覆盖校验（Rust 7/7、Electron 6/6）。六次根进程启动和两版 helper 均正常退出 0，已观测所属进程全部退出，没有强制结束进程。此前 [第一轮失败记录](<../test-results/rust-performance-final.json>)（PDH 同名实例覆盖）和 [第二轮失败记录](<../test-results/rust-performance-final-v2.json>)（复用配置启动的 CDP 端口超时）均保留，不计入本次比较。

每版仅测三次启动与一段约 60 秒空闲，运行顺序固定，未随机交替或形成统计置信区间；结果只说明本机、本次空账本场景。定时进程扫描可能漏掉两次扫描之间出生并退出的进程，采样峰值不是 ETW 级绝对峰值。这些数据不能证明大账本查询、写入或交互提速，也不能推广为所有硬件、账本规模或系统冷缓存条件下的性能结论。

## 安装、便携与发布

版本化成品发布在 [Rust Beta 发布目录](<F:/EngineeringWorkbench-Releases/2.0.0-beta.1-rust/release-manifest.json>)，安装包 **3,213,362 字节（3.0645 MiB）**，便携 ZIP **4,285,572 字节（4.0870 MiB）**，release 清单、单独 SHA256 文件和便携 payload 清单相互匹配。Electron 1.1.1 ZIP 为 182,751,896 字节（174.29 MiB），本次 Rust ZIP 小约 97.65%；Rust 使用电脑已有的 WebView2，不包含该运行时的安装体积，不能把下载大小下降等同于所有系统组件合计占用下降。

- [安装取消通过](<../test-results/rust-installer/cancel-final-v2.json>)：发布安装器可选择中文目录并取消，不创建所选目录，不启动程序。
- [完整安装向导通过](<../test-results/rust-installer/install-final-v3.json>)：选择新的中文安装目录，经过开始菜单、解压完成后的“下一步”和最终完成页，安装器 exit 0。向导启动 0.255 秒，点击安装至最终完成页约 1.336 秒；这是一轮操作记录，不是启动性能基准。运行复选框类型为自动复选框，BM_GETCHECK 回读由 1 变为 0。
- [安装文件与独立标识通过](<../test-results/rust-installer/payload-final-v3.json>)：安装后 EXE SHA256 为 `7BD0D1A6358DE9B6E65062ACFFBCA391C530C5CD4F6DC9BC3BBB3554D065F19E`。与发布 portable EXE 仅差 offset 10897877–10897879 的三个字节，即 Tauri 包类型 `UNK` → `NSS`；在内存还原此标记后，完整 SHA256 等于源 EXE，其他字节相同。独立 Beta 的两个注册项、版本、安装路径、开始菜单目标和 AppUserModelID 均匹配。
- [安装后桌面回归 12 项通过](<../test-results/rust-installed-desktop/run-1hFTzb/evidence.json>)：直接运行安装目录中的 `NSS` EXE，使用独立中文账本，完成真实 IPC、业务 CRUD、账务回算、拒绝写入回滚、独立报价、附件预览、窗口控制、快捷键及重启持久化。两次 root 均正常 exit 0，没有强制结束。
- [便携 ZIP 全流程通过](<../test-results/rust-portable-final/run-GFZ71e/evidence.json>)：不设置数据目录覆盖、不启用 CDP，真实启动中文目录 A；正常退出后用核心 CLI 写入唯一中文项目、12345 分收入和 68 字节 UUID PNG，整体移动到中文目录 B，再真实启动。实际 renderer 中可见的完整单元格名称精确匹配唯一对方、类别、项目，金额为 ¥123.45，节点有正的可见边界且属于已核验进程。两次 CLI 的完整业务快照相同，PNG SHA256 一致，原 A 消失，四个发布文件哈希未变。
- 便携成功轮两次 root 均由所属窗口 WM_CLOSE 正常退出 0，每次六个已观测 WebView2 后代和两次 CLI 也均 exit 0；最终 cleanup 为空，无强制结束。未把失败轮次中的清理动作改写为通过。

先前安装验收遗漏 Tauri 的欢迎页、开始菜单消息和解压完成后“下一步”，便携验收遇到已退出进程的重复 image 查询以及 UIA 合并单元格名称；相关失败与诊断证据均保留。本轮修正验收工具，未为通过测试改动发布 EXE。首次安装后的桌面检查因指定父目录尚不存在而在启动应用前失败，已保留该记录并使用新建隔离父目录重跑。

## 隔离与数据保护

Rust 默认数据在 `%APPDATA%\EngineeringWorkbenchRustBeta\data`；便携版保留 `portable.flag` 后使用 EXE 同目录的 `data`。WebView2 缓存另存，不属于业务备份。旧 Electron 正式账本和源码旧账本不自动迁移；旧版完整备份只能显式导入空 Rust 账本。

[最终只读保护比较通过](<../test-results/rust-production-protection/after-final.json>)：既有六个受保护文件的字节数与 SHA256、两个 Electron 正式安装注册项的全部名称和值均与 [验收前快照](<../test-results/rust-production-protection/before.json>) 一致。检查包含正式账本、源码旧账本及 WAL/SHM、旧版安装包和 ZIP；检查脚本没有写入这些受保护对象。所有 native 验收使用独立目录；安装向导只操作隔离 Beta 注册项。

## 本轮边界

- 本机为已有 WebView2 的 Windows x64；未在缺少 WebView2 或断网下载运行时的干净系统重测。
- 鼠标物理拖动、系统默认附件查看程序、运行中覆盖安装、完整升级/卸载矩阵与所有磁盘/权限故障没有逐项做真实桌面验收。
- 截图有留存，当前图像工具不可用，未把截图保存等同于人工视觉审阅；UI 通过由实际元素、图片解码、窗口状态与业务断言支撑。
- 性能采用有限样本和定时采样，未清空操作系统缓存；不能代表所有硬件、账本规模或 ETW 级峰值。

复现命令与迁移规则见 [README](<../README.md>) 和 [实施记录](<RUST-MIGRATION-PLAN.md>)。旧 Electron 的历史安装验收仅保留为旧版证据，不计入此 Rust Beta。
