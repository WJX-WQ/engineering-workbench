# 模块与文件路径

所有路径均相对于仓库根目录 `F:\AI工程工作台`。

## 先读的规范与启动入口

| 文件 | 用途 |
| --- | --- |
| [README.md](../README.md) | 安装、开发、生产启动、配置、备份与范围 |
| [workbench.cmd](../workbench.cmd) / [workbench.ps1](../workbench.ps1) | Windows 启动与验证入口，自动寻找 Node/pnpm；cmd 兼容本机脚本执行策略 |
| [server/src/schema.sql](../server/src/schema.sql) | 完整 SQLite 表、约束、索引和视图 |
| [API.md](API.md) | 完整 REST 接口、请求字段与计算口径 |
| [shared/types.ts](../shared/types.ts) | 前后端共同遵循的数据结构 |
| [UI-PLAN.md](UI-PLAN.md) | 首页布局与交互要求 |
| [DESIGN.md](../DESIGN.md) | 界面长期约定 |

## Windows 桌面运行层

| 文件 | 职责 |
| --- | --- |
| [启动工程工作台.cmd](../启动工程工作台.cmd) | 双击调用桌面启动器，优先启动已安装版；未安装时使用本地已有桌面构建产物 |
| [desktop/main.ts](../desktop/main.ts) | 原生窗口、单实例、内部服务生命周期、快捷键、受限 IPC 和附件系统打开 |
| [desktop/preload.ts](../desktop/preload.ts) | contextIsolation 下的最小 window.desktop 桥接 |
| [desktop/backend.ts](../desktop/backend.ts) | 独立 Node 后端、用户数据目录、旧 SQLite/WAL 迁移、数据库及附件备份 |
| [desktop/tsconfig.json](../desktop/tsconfig.json) / [desktop/package.json](../desktop/package.json) | 桌面类型检查和应用入口元数据 |
| [scripts/build-desktop.mjs](../scripts/build-desktop.mjs) | 主进程/preload/backend 打包、捆绑 Node 与 SQLite、图标、运行层 smoke test |
| [scripts/launch-desktop.mjs](../scripts/launch-desktop.mjs) | 优先运行已安装版；回退时将本地构建运行文件放入英文目录，清理 Electron/Node 启动环境，兼容中文源码路径；不搬动账本 |
| [electron-builder.config.cjs](../electron-builder.config.cjs) | Windows x64 成品、当前用户 NSIS 安装器、快捷方式、保留用户数据 |
| [DESKTOP-ARCHITECTURE.md](DESKTOP-ARCHITECTURE.md) | 桌面架构、打包与迁移细节 |

## 后端

| 文件 | 职责 |
| --- | --- |
| [server/src/index.ts](../server/src/index.ts) | HTTP 启动、端口、信号关闭 |
| [server/src/app.ts](../server/src/app.ts) | Express 工厂、路由、错误返回、生产 SPA |
| [server/src/db.ts](../server/src/db.ts) | SQLite 连接、建库、WAL 与外键；schema v2 添加式升级，保留更高版本号 |
| [server/src/repository.ts](../server/src/repository.ts) | CRUD、筛选汇总、项目账本、节点与材料商余额、提醒；已有报价的材料商删除 409 保护 |
| [server/src/material-prices.ts](../server/src/material-prices.ts) | 报价字段/查询校验、CRUD、字面搜索、组合精确筛选、全局先选最新、同签名历史、分页前统计；独立于财务余额 |
| [server/src/validation.ts](../server/src/validation.ts) | Zod 请求校验、真实日期、金额与安全整数 |
| [server/src/models.ts](../server/src/models.ts) | 后端行类型和内部辅助类型 |
| [server/src/dates.ts](../server/src/dates.ts) | 上海业务日及日期窗口 |
| [server/src/uploads.ts](../server/src/uploads.ts) | Multer、上传类型/大小/签名校验、UUID 地址 |
| [server/src/seed.ts](../server/src/seed.ts) | 显式导入虚构示例，保护非空账本 |
| [scripts/copy-schema.mjs](../scripts/copy-schema.mjs) | 构建时复制 schema 至编译目录 |

## 前端基础

| 文件 | 职责 |
| --- | --- |
| [client/src/main.tsx](../client/src/main.tsx) / [client/src/App.tsx](../client/src/App.tsx) | SPA 入口、导航、路由、页面错误边界 |
| [client/src/styles.css](../client/src/styles.css) | Tailwind、桌面视觉变量、标题栏/侧栏/状态栏、独立滚动工作区与最小桌面窗口布局 |
| [client/vite.config.ts](../client/vite.config.ts) | 前端构建与开发 API/上传代理 |
| [client/src/api.ts](../client/src/api.ts) | fetch REST、查询参数和统一错误 |
| [client/src/hooks/data.tsx](../client/src/hooks/data.tsx) | 资源加载、取消请求、刷新、保存与反馈 |
| [client/src/components/ui.tsx](../client/src/components/ui.tsx) | 表单字段、面板、对话框、确认删除、汇总与分页 |
| [client/src/components/attachments.tsx](../client/src/components/attachments.tsx) | 附件上传、展示和移除引用 |
| [client/src/lib/money.ts](../client/src/lib/money.ts) | 元/分精确转换与格式化 |
| [client/src/lib/format.ts](../client/src/lib/format.ts) | 业务日期与预填记账链接 |
| [client/src/lib/labels.ts](../client/src/lib/labels.ts) | 类型和状态中文名 |

- [client/src/modules/settings/DataBackupPage.tsx](../client/src/modules/settings/DataBackupPage.tsx)：真实数据目录、系统打开目录、原生文件夹选择及数据库/附件备份反馈。
- [client/src/components/HelpDialog.tsx](../client/src/components/HelpDialog.tsx)：桌面使用帮助与快捷键说明。
- [client/src/types/desktop.d.ts](../client/src/types/desktop.d.ts)：受限 preload 桥接的前端类型。

## 首页三块布局

- [DashboardPage.tsx](../client/src/modules/dashboard/DashboardPage.tsx)：快捷收入/支出、本月汇总、最近 5 笔及编辑，页头“查材料价格”进入报价目录。
- [Reminders.tsx](../client/src/modules/dashboard/Reminders.tsx)：到期合同/待付款/待收款标签页；逾期提示；带合同、节点和剩余金额的记账入口。
- [SupplierQuickSearch.tsx](../client/src/modules/dashboard/SupplierQuickSearch.tsx)：下方材料商名称/品类速查。

## 财务与项目

- [TransactionsPage.tsx](../client/src/modules/transactions/TransactionsPage.tsx)：财务列表、筛选、全量汇总和分页。
- [TransactionForm.tsx](../client/src/modules/transactions/TransactionForm.tsx)：新增/编辑表单、合同/材料商/节点联动、凭证、快捷对话框。
- [TransactionPages.tsx](../client/src/modules/transactions/TransactionPages.tsx)：独立记账页和 URL 预填。
- [TransactionTable.tsx](../client/src/modules/transactions/TransactionTable.tsx)：可编辑收支明细。
- [ProjectsPage.tsx](../client/src/modules/projects/ProjectsPage.tsx)、[ProjectForm.tsx](../client/src/modules/projects/ProjectForm.tsx)：项目维护。
- [LedgerPage.tsx](../client/src/modules/projects/LedgerPage.tsx)：单项目收支账本。

## 合同

- [ContractsPage.tsx](../client/src/modules/contracts/ContractsPage.tsx)：列表、搜索、筛选与新建。
- [ContractForm.tsx](../client/src/modules/contracts/ContractForm.tsx)：合同资料、扫描件及编辑限制。
- [ContractDetailPage.tsx](../client/src/modules/contracts/ContractDetailPage.tsx)：概况、余额、节点与流水。
- [ContractComponents.tsx](../client/src/modules/contracts/ContractComponents.tsx)：合同表格和汇总。
- [PaymentForm.tsx](../client/src/modules/contracts/PaymentForm.tsx)、[PaymentsTable.tsx](../client/src/modules/contracts/PaymentsTable.tsx)：收付款节点维护和去记账。

## 材料商

- [SuppliersPage.tsx](../client/src/modules/suppliers/SuppliersPage.tsx)：材料商列表、名称/品类筛选与维护，“材料价格目录”入口。
- [SupplierForm.tsx](../client/src/modules/suppliers/SupplierForm.tsx)：联系、银行、税号、状态、常用设置。
- [SupplierDetailPage.tsx](../client/src/modules/suppliers/SupplierDetailPage.tsx)：采购合同、付款流水、采购/已付/应付余额；“查看报价”按当前材料商预筛选目录。
- [MaterialPricesPage.tsx](../client/src/modules/suppliers/MaterialPricesPage.tsx)：`/suppliers/prices` 报价目录、元转分表单、三态税价、全字段搜索与精确高级筛选、最新/历史、排序分页及增删改；支持 `supplier_id` 预筛选。
- [material-prices.css](../client/src/modules/suppliers/material-prices.css)：报价筛选、录入、目录与历史表格的布局和响应式样式。

## 自动化验收

| 文件 | 验证范围 |
| --- | --- |
| [server/test/api.test.ts](../server/test/api.test.ts) | API CRUD、约束、联动、提醒、附件、显式示例数据 |
| [server/test/material-prices.test.ts](../server/test/material-prices.test.ts) | 报价 CRUD、搜索/组合筛选/排序分页、税价及签名边界、先最新后筛选、历史、参数校验、材料商删除保护、v2 增量迁移与财务余额不变 |
| [e2e/material-prices.spec.ts](../e2e/material-prices.spec.ts) | 报价界面录入/编辑/删除、搜索与价格范围、最新/历史、材料商预筛选及财务汇总不变的浏览器验收用例 |
| [tests/closed-loop.test.ts](../tests/closed-loop.test.ts) | 独立跨模块闭环、退款净额、分页汇总与项目账本 |
| [tests/money.test.ts](../tests/money.test.ts) | 元转分精度、非法格式和展示往返 |
| [tests/persistence.test.ts](../tests/persistence.test.ts) | 关闭并重新打开真实磁盘 SQLite 后的数据与汇总持久化 |
| [e2e/workbench.spec.ts](../e2e/workbench.spec.ts) | 桌面界面 Chrome 回归、真实记账闭环、最小窗口和业务截图 |
| [desktop-tests/desktop.spec.ts](../desktop-tests/desktop.spec.ts) | 打包 exe、安全桥接、原生快捷键、付款闭环、备份、重启、迁移 |
| [playwright.desktop.config.ts](../playwright.desktop.config.ts) | Windows 成品测试配置和独立测试输出 |
| [scripts/desktop-task.mjs](../scripts/desktop-task.mjs) | 复用调用它的 pnpm 路径组织桌面开发、打包和验收 |
| [playwright.config.ts](../playwright.config.ts) | 本机 Chrome、隔离服务、失败追踪 |
| [scripts/e2e-server.ts](../scripts/e2e-server.ts) | 独立内存数据库和测试上传目录 |
| [VERIFICATION.md](VERIFICATION.md) | 实际执行结果、截图与交付限制 |
