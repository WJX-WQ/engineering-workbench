# Windows 10/11 与 WebView2 验收流程

## 目的与边界

本文件定义 beta.11 的 Windows 环境采集和干净环境验收。环境探针只能描述当前主机；它不会安装/移除 WebView2，不运行安装器或更新器，不触碰真实账本，也不测试写入权限。**本机发现 WebView2、Windows 10 或 Windows 11，不等于任何安装/更新场景通过。**

项目约定要求保留已有安装、账本、附件、备份和历史发布物，并且测试只使用隔离数据，见 [AGENTS.md](<../AGENTS.md>)。当前已知主机 HKCU 卸载记录指向 `F:\工程工作台` 的 beta.10 安装。不要在这个 Windows 用户下启动 NSIS/真实 updater；即使给安装器指定新目录，同一 HKCU 产品注册和用户开始菜单仍会被触碰。使用全新 disposable VM；次选是在该 Windows 主机创建独立、标准权限、无 beta 安装记录的新 Windows 用户，并确认用户配置文件、HKCU 注册表和开始菜单均独立。优先级仍是 disposable VM。

[Tauri 配置](<../src-tauri/tauri.conf.json>)声明 `downloadBootstrapper`（静默下载 WebView2 bootstrapper）；[NSIS hooks](<../src-tauri/nsis/hooks.nsh>)会处理当前用户的卸载数据保存/删除，因此禁止用主用户或已有产品注册项执行安装/卸载试验。便携版不由 NSIS 安装；应用需要系统 WebView2 Runtime。

[只读环境探针](<../scripts/measure-rust-windows-environment.ps1>)采集 OS/架构、标准位置可见的 WebView2 版本、固定磁盘剩余空间、当前用户是否管理员、Windows Sandbox/Hyper-V 只读可用性，以及当前用户下是否存在该产品的卸载记录。输出为 stdout JSON；不创建证据文件、不发网络请求、不测写权限。脚本列出标准注册表/安装位置的可见信息，但只读盘点无法证明 Runtime 缺失；`detected: false` 不是缺失验收。访问受限或非标准安装路径也可能导致信息不完整。

```powershell
pwsh -NoProfile -NonInteractive -File .\scripts\measure-rust-windows-environment.ps1
```

若需保留探针结果，把 stdout 另行归档到**新建的验收证据目录**；归档是独立的人工证据保存操作，不是探针自身行为。分享前检查输出中没有敏感上下文。探针 JSON 的 `probeKind` 必须是 `read-only-environment-inventory-not-acceptance`；不要把探针状态改写成验收结果。

## 隔离与准备

1. 选 Windows 10 x64 和 Windows 11 x64 的干净 VM；分别记录 SKU、版本/build、架构、VM 镜像时间、WebView2 Runtime 状态、磁盘总量/可用量和网络模式。Windows 11 与 Win10 的结论不得互相代替。
2. 测试 VM 不得含该产品的既有用户安装、卸载记录、数据目录、开始菜单快捷方式或旧更新缓存。先用探针只读检查当前 VM 用户的卸载记录；有记录即换 VM/快照，不删除该记录。
3. VM 使用新的普通（非管理员）Windows 用户。确需管理员操作的 VM 准备动作由管理员在快照外完成；应用验收仍以普通用户运行。避免在同一 VM 快照中叠加不同场景。
4. online 场景通过 VM 自己的 NAT/网络访问 GitHub 和微软 WebView2 官方分发；不映射主机目录、不复制主机用户数据。offline 场景使用独立快照/VM，从只读 ISO 或虚拟光驱装入核验过 hash 的测试安装器/ZIP，然后让虚拟机网络适配器断开。不要改主机防火墙。
5. NSIS 全新安装验收直接使用 beta.11；真实在线升级验收另从 beta.10 开始，分别使用干净 VM/快照。确认弹窗或 `/D=<绝对隔离目录>` 指向 VM 测试目录；不能以“目录不同”代替“用户/注册表隔离”。不允许安装到测试人员现有 profile。每次执行前后保存 VM 快照或丢弃 VM。
6. 为安装版准备测试账本：只在新 VM、新用户和隔离数据位置通过应用生成一组可识别的项目、流水及附件。测试开始前备份并记录 `workbench.sqlite` 健康检查、逻辑记录和附件 SHA-256。不得从主机导入真实账本。
7. 更新验收须使用真实 beta.10 → 同公钥签名的 beta.11 公共 Release。隔离预检脚本 [test-rust-updater.mjs](<../scripts/test-rust-updater.mjs>) 默认要求当前无更高版本；Release 发布后可用 `--expect-update 2.0.0-beta.11` 检查 GitHub 发现、精确版本、资产 URL、清单解析和签名字段存在。该预检始终不下载安装器/ZIP 载荷、不启动安装器；`latest.json` 响应本身未签名，签名字段非空不等于载荷签名或签名版本绑定已验证。它不替代离线载荷签名验证，也不替代 disposable VM/user 中的在线安装、数据保留和便携 ZIP 验收。测试源 EXE、NSIS 包和便携 ZIP 必须记录 SHA-256。

### 发布物与安装 payload 的签名证据

以下检查只在验收人员准备好的隔离 VM/用户及专用目录执行。先从发布者独立核对并固定证书 DER 的 SHA-256 指纹，设置 `WORKBENCH_WINDOWS_PUBLISHER_SHA256`；不能从待测 EXE 临时提取指纹并把它当作信任依据。同时设置 `WORKBENCH_REQUIRE_AUTHENTICODE=1`，确保后续工具不会沿用本地 unsigned 构建的可选校验模式。

- 对实际 beta.11 发布目录运行 `pnpm run verify:rust:release --release "<绝对发布目录>" --require-authenticode`。保存 JSON 报告和 SignTool 日志，核对安装包、便携 EXE 与从 NSIS 解出的 EXE 的发布者 pin、有效签名、代码签名 EKU、时间戳以及 Tauri 安装包签名/版本绑定。仅更新元数据预检不能替代这一步。
- 全新安装和真实升级后，使用 [verify-rust-installed-payload.ps1](<../scripts/verify-rust-installed-payload.ps1>)，传入 `-ReleaseDirectory`、`-InstalledDirectory` 和新的 `-Report` 路径。调用时必须保留上述两个环境变量；如果对应签名脚本单独调用，必须传 `-RequireValid -ExpectedPublisherSha256 <固定指纹>`。确认报告 `releaseSigningGateSatisfied === true`，且 `authenticode.portable` 和 `authenticode.installed` 均存在、状态为 `valid` 且发布者指纹匹配。通用 `status=passed`、归一化 payload 相同、`authenticode=null` 或缺失/为 false 的 `releaseSigningGateSatisfied` 不能证明签名门禁通过。安装目录须满足脚本的固定隔离根 `F:\EngineeringWorkbench-Installer-Verification\`；在 disposable VM 准备该目录，缺少条件则记录 blocked，不改用现有安装目录。
- 当前 [Authenticode 检查脚本](<../scripts/check-rust-authenticode.ps1>) 通过时间戳证书存在及 SignTool 信任验证记录 `timestamped=true`，没有独立断言时间戳协议类型、文件摘要算法和时间戳摘要算法。签名生产端使用 `/fd SHA256 /tr … /td SHA256`；验收应保留该签名命令的实际执行日志，并另附可复核的签名结构、RFC3161 类型和两处 SHA-256 摘要算法检查证据。尚无这份证据时该子项保持 pending/blocked，不能仅凭 `timestamped=true` 声称已独立验证 RFC3161/SHA-256。

### Windows Sandbox 配置模板（人工保存；不是本仓库额外交付文件）

若当前 Windows SKU/功能和硬件支持 Windows Sandbox，可将以下文本在验收人员明确操作时保存为 `EngineeringWorkbench-Beta11-Online.wsb`，然后在 Windows Sandbox **内**下载公开测试包。不要通过注册表、组策略、DISM 或脚本启用 Sandbox 功能；若它当前未启用，改用预先配置的 disposable VM，并交由系统管理员另行批准。

```xml
<Configuration>
  <VGpu>Disable</VGpu>
  <Networking>Enable</Networking>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <PrinterRedirection>Disable</PrinterRedirection>
</Configuration>
```

模板不映射任何主机目录。offline 用例必须使用单独 VM/快照和只读虚拟介质；不要把该模板的 Networking 开启状态误认为 offline 测试。

## 场景执行顺序

### A. WebView2 已安装，在线，Windows 10 与 11 各做两轮独立验收

#### A1. 直接安装 beta.11

1. 从干净快照只读探测，确认 WebView2 版本可见、当前用户无产品卸载记录、当前 Windows x64。记录镜像、标准用户身份与 beta.11 NSIS 的长度、SHA-256 和签名证据。
2. 直接将 beta.11 NSIS 安装到隔离目录，普通用户交互完成安装。验证开始菜单、卸载记录、程序路径和准确版本均属于 VM 测试账户，并按上节要求核对安装 payload 与 Authenticode。
3. 首次启动检查首页和数据库页，只用新账本生成可识别的业务/附件夹具。完整退出并再次启动两次，核对数据路径、schema 4、SQLite `integrity_check`、`foreign_key_check`、业务内容和附件 SHA-256，保存退出码、日志与截图。

A1 结果分别归入 `win10-runtime-present-install-online`、`win11-runtime-present-install-online`。通过标准是 beta.11 在没有产品安装历史的环境中直接安装、首次启动、写入及两次重启均正常，且签名和安装身份符合预期。它不能由下述升级结果替代。

#### A2. beta.10 → beta.11 真实在线升级

1. 另开干净 VM/快照，确认 Runtime、Windows x64 及产品无安装历史；不要复用 A1 已安装 beta.11 的环境。普通用户先安装 beta.10 NSIS 到隔离目录，记录其版本、SHA-256、开始菜单和卸载记录；验证程序、首页和数据库页可工作。
2. 仅用新账本生成业务/附件夹具，完整退出程序，再制作独立备份并记录数据库健康、逻辑记录和附件校验值。
3. 从 beta.10 应用执行“检查更新” → beta.11 → 用户确认 → 下载 → Tauri 载荷签名/版本绑定校验 → 安装器启动。记录 UI 事件、准确时间、下载字节、退出码、安装器进程身份、安装目录、版本及签名证据；元数据检查通过不能替代实际下载后的校验。
4. 首次启动 beta.11 后验证数据路径、schema 4、SQLite `integrity_check`、`foreign_key_check`、业务逻辑记录、附件逐个 SHA-256、应用退出码，再正常退出并重启两次。与步骤 2 比对；升级不得要求删除数据。再次按上节要求核对升级后的安装 payload 与 Authenticode。
5. 从各自独立快照另测用户取消、网络中断、GitHub API 429/403（可通过隔离测试代理/服务响应，不修改主机网络设置）及下载失败：应能重试，不能提前启动安装器或损坏原账本。

A2 结果分别归入 `win10-runtime-present-update-online`、`win11-runtime-present-update-online`。通过标准：版本和签名都与实际公开的 beta.11 一致；安装器成功启动并升级；两次重启均正常；数据库完整性、预期业务内容及附件 hash 完全符合测试夹具；取消/下载错误可恢复。安装器退出或应用显示“更新成功”本身不充分。

### B. WebView2 缺失，在线，Windows 10 与 11 各一轮

1. 使用来源可信且已知不带 WebView2 的干净 Windows image/VM 快照；结合镜像清单及只读注册表/标准安装目录检查确认 Runtime 缺失。探针的 `detected: false` 单独不足以确认缺失。若仍发现 WebView2，**不可卸载或删除**来制造条件，记为 blocked 并换干净镜像。
2. 确认 VM 能通过官方网络获取 Tauri 配置的 WebView2 download bootstrapper，并记录时间、代理/网络策略和微软下载结果；不预先安装 Runtime。
3. 安装 beta.11 NSIS。验证静默 bootstrapper 是否能在普通用户场景完成 Runtime 部署；按提示启动应用后检查 WebView2 进程、应用窗口、前端路由、SQLite 创建及一次重启。
4. 对安装器下载失败、代理阻断/断网和用户取消重复一次；确认失败信息可理解、无半安装快捷方式/产品记录导致不可重试，且无任何用户账本被创建或覆盖。

如果 VM 基础镜像已经含 WebView2，缺失场景未测试，不能因在线安装成功判定该场景通过。

### C. WebView2 缺失，断网，Windows 10 与 11 各一轮

1. 从确认不含 WebView2 的 VM 快照准备测试包，离线介质只读挂载，断开**该 VM 的**虚拟网卡。再用探针确认仍缺 Runtime；探针本身不会检测网络。
2. 在 VM 内普通用户下运行 NSIS 安装器；此用例预期是下载 bootstrapper 失败并安全拒绝/清晰告知需要联网，而不是“安装成功”。记录安装器结果、进程/退出状态及测试用户的 HKCU/快捷方式前后差异。
3. 确认无损坏或覆盖其他数据；恢复网络后可重新执行安装，或按设计通过官方 Runtime 安装包解决后重试。不得通过关闭主机防火墙或清理主机 WebView2 Runtime 进行准备。

预期安全拒绝不等于产品支持离线安装 Runtime。若产品要求离线可用，需另行决策 Fixed Version/离线安装包并建立独立架构和更新计划。

### D. 权限、磁盘空间与中文路径

每项在 Windows 10/11 隔离 VM 以普通用户执行，且新建快照。

- **标准权限**：在没有管理员令牌的 VM 新用户下做 current-user 安装、首次启动、更新、重启和卸载/保留数据演练。`currentUser` 模式应仅操作目标测试用户；不能出现提权提示循环、写入其他用户 profile 或删错账本。确认卸载“保留数据”副本在同用户重新安装后恢复。由于 [NSIS hooks](<../src-tauri/nsis/hooks.nsh>)含数据保留/删除分支，任何删除选择仅作用于本 VM 的合成 fixture。
- **受保护路径/拒绝权限**：对只读/拒写目录或 VM 内受限磁盘检查安装失败反馈、无部分可运行程序、无误删数据。不要修改主机 ACL/安全策略；实验仅限 disposable VM 快照。
- **低空间**：用 disposable VM 的小容量虚拟磁盘和快照构造受控空间不足；不在主机填充磁盘，不运行 destructive filler 脚本。分别覆盖安装前空间不足、下载/解包期间空间不足和升级失败后的重新启动。记录测试前、触发点与回收快照后的空间。预期安全失败、旧版本仍可启动且隔离账本可恢复；不可因不稳定或硬关机标记通过。
- **中文/空格路径**：在 VM 内新建仅含测试数据的中文用户/目录和带空格安装路径，安装、启动、写入附件、退出、更新再启动。便携版按 E 节分别执行真实 beta.10 → beta.11 ZIP 更新和另一份新解压 beta.11 的整目录移动；移动时同一 payload 不变的结果不能代替版本更新。
- **便携 WebView2**：分别在 Runtime 已安装/确认缺失的快照启动 beta.11 portable。Runtime 已安装的首次启动和数据结果随 E 节归入相应 OS 的中文/空格路径场景。缺失场景必须用 NSIS/bootstrapper 执行前的独立缺 Runtime 快照，在线、断网各测；记录 portable 的进程、退出/报错、运行时安装指引截图及数据前后状态。应明确失败并提供指引，不得声称 portable ZIP 携带或安装了 Runtime。在线缺失的 portable 子证据分别归入 `win10-runtime-missing-online`、`win11-runtime-missing-online`，断网缺失的归入 `win10-runtime-missing-offline`、`win11-runtime-missing-offline`，与各项 NSIS 结果分别保存。未执行 portable 子项时，对应矩阵行不能仅凭 NSIS 结果标为 passed。

### E. 便携 ZIP 手动更新与独立移动，Windows 10/11 分别执行

1. 在 Runtime 已安装的干净隔离 VM、普通用户和中文/空格测试路径中，从真实 beta.10 便携 ZIP 新解压一份副本。记录来源、ZIP 与程序文件长度/SHA-256、准确版本和便携数据路径，不修改历史发布目录。只在此副本生成合成项目、流水及附件夹具，记录 schema 4、SQLite 健康、逻辑业务记录和每个附件 SHA-256。
2. 从 beta.10 的便携更新入口发现并获取真实 beta.11 公共 Release 的 ZIP；记录入口指向的准确 tag/URL、下载结果、长度与 SHA-256，核对发布清单及上节所要求的签名证据。另在新的 staging 目录解压并核对 beta.11 程序文件。更新入口只能提供 ZIP，不启动 NSIS。
3. 完整退出 beta.10，确认该副本应用及其所属 WebView2 子进程已退出。在外部新目录备份整个合成账本与附件。仅按 beta.11 便携清单替换测试副本中的程序文件、`portable.flag`、说明及清单；保留原 `data`、附件和备份，不把新解压目录整体覆盖到数据目录，不替换运行中的 EXE。保存实际替换文件列表、前后 SHA-256 和备份位置。
4. 在原测试目录启动替换后的 beta.11，确认准确版本、便携模式和数据路径不变。核对 schema 4、`integrity_check`、`foreign_key_check`、逻辑业务记录及附件 SHA-256，再正常退出并重启两次。数据库文件可能因正常运行发生字节变化，数据保留结论须依赖健康检查、逻辑记录和附件比对；记录启动/退出状态及恢复结果。
5. 另在新快照/运行目录从 beta.11 ZIP 新解压一份程序，按 [test-rust-portable.mjs](<../scripts/test-rust-portable.mjs>) 的 fresh-run-root、无初始 data/cache 等条件执行整目录移动测试，验证程序文件不变且移动后的 ledger/附件一致。脚本的固定验收根须在 disposable VM 中预先准备；不要复用步骤 1–4 的升级目录，不修改既有版本或用户数据。

首次启动、真实 ZIP 版本替换及独立移动分别保存证据，归入 `win10-chinese-and-space-paths`、`win11-chinese-and-space-paths` 的便携子项；三者不能互相代替。保留 beta.10/11 两套包和文件 hashes、合成夹具摘要、替换列表、签名报告、前后版本/路径截图与两次重启结果。缺包、签名、隔离条件或任一子项证据时保持 pending/blocked。

## 证据与状态定义

每个 scenario 至少保存：VM/OS/build/architecture、镜像或快照标识、用户是否管理员、WebView2 发现版本、artifact 名称/长度/SHA-256、网络模式、初末磁盘空间、安装/升级步骤时间、退出码、进程与安装目录、测试数据库摘要、附件 hashes、截图/日志、失败及恢复情况。证据放在仓库外的专用新目录；使用新名字，禁止覆盖旧报告。

仅有执行者核对过的完整验收证据才允许将 scenario 标为 `passed`。其余允许值：

- `pending`：尚未运行，或缺少完整证据；
- `blocked`：有明确隔离/设备/镜像/签名/发布条件阻止安全执行；
- `failed`：已执行且断言未通过；
- `passed`：按上述通过标准完整执行，并有可复核证据。

只读环境探针、合成 updater UI、桌面 UI 可启动、安装器构建成功、或相邻 Windows 版本通过，都不能升级另一个场景的状态。对 `pending`/`blocked` 不允许写 success 断言。beta.11 在 Windows 10 与 Windows 11 的已装、缺失在线、缺失离线、权限、低空间和中文路径关键场景均通过前，不可宣称干净环境或缺 WebView2 情况已经验收。

## 已知基线

执行环境维护者已确认当前主机是 Windows 10 Pro build 19045、能检测到 WebView2，并且同一 Windows 用户 HKCU 中已有 beta.10 卸载记录，安装位置为 `F:\工程工作台`。只读探针还确认当前用户是管理员、Windows Sandbox 未安装且功能为 Disabled、Hyper-V 为 Disabled；不要为本轮验收启用这些主机功能。当前主机因此没有可用的本地 disposable VM，本机真实在线安装更新、NSIS 安装/卸载和“缺失 WebView2”场景均**不得运行**；它们必须由外部隔离测试用户或干净 VM 执行。本机曾用 beta.10 EXE 副本运行隔离预检：实时 GitHub 检查无更高版本，隔离安装器调用被拒绝，合成更新 UI 测试通过，原 EXE 哈希不变。该部分证据已记录于 [beta.11 验收矩阵](<./releases/2.0.0-beta.11-windows-matrix.json>)，不代表 beta.11、真实安装升级或任何矩阵场景通过。
