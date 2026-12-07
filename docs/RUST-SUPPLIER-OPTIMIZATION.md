# Rust 材料商汇总优化记录（2026-12-07）

本轮优化 Rust/Tauri 中的材料商汇总，不修改数据库 schema、API 返回字段或界面。改动随 [2.0.0-beta.7](<releases/2.0.0-beta.7.md>) 提供 Windows x64 安装版与便携版；历史 2.0.0-beta.6 发布物保持不变，不包含本次优化。

## 改动与原因

原 [材料商列表实现](<../src-tauri/crates/workbench-core/src/repository.rs>) 为每家材料商分别查询采购合同与归属流水。返回 N 家材料商需要 `1 + 2N` 次读取；归属流水使用 `COALESCE(t.supplier_id,c.supplier_id)`，重复扫描的成本会随材料商数量增加。首页也调用这套汇总。

现在保留原列表筛选和排序，复用筛选条件构造 `selected_suppliers`，用两次批量查询读取已选材料商的合同与流水。非空列表共 3 次读取，空列表仅 1 次。材料商详情继续使用原有单家计算路径，作为对照。

[逐行读取实现](<../src-tauri/crates/workbench-core/src/lib.rs>) 沿用原有 SQLite 到 JSON 解码及非法整数拦截，批量计算逐条消费数据，仅保留当前一行和按材料商 ID 保存的累计表，无需把全部流水 JSON 留在内存中。金额累计使用 `i128`，在最终输出采购、已付与应付差额时检查 JavaScript 安全整数范围。

保留的业务规则：

- 采购额只统计采购合同。
- 流水有明确材料商时优先使用该归属，缺失时才回退到合同材料商。
- 支出增加已付，收入作为退款冲减，关联材料商与合同的同一流水只算一次。
- 名称/品类搜索、品类成员筛选、状态、常用标记和原排序不变。
- 先筛选材料商再解码金额，未选中材料商的历史坏金额不影响较窄搜索。
- 中间累计暂时越过安全整数、随后被退款抵消时，允许最终合法结果。

## 同机实测

基线为 `a1fded83df871b038b7af8ab5631f039f3471e78` 的核心实现，加上同一份隔离基准；优化后使用当前工作区源码。两次均为 Windows x64、同一独立 Rust 工具链、release 模式、新建临时目录中的 SQLite 账本。

固定夹具：400 家材料商、4,000 份合同、40,000 条流水，包含退款、合同回退归属和显式材料商优先归属；付款节点数为 0。每个场景先预热 1 次，再测量 9 次取中位数。

| 场景 | 优化前中位数 | 优化后中位数 | 耗时下降 |
|---|---:|---:|---:|
| 完整材料商列表 `/suppliers` | 4,837.09 ms | 54.94 ms | 98.86% |
| 首页 `/dashboard` | 4,989.43 ms | 118.21 ms | 97.63% |
| 单家搜索 `/suppliers?q=材料商0001` | 11.75 ms | 11.50 ms | 2.15% |

完整列表和首页在本夹具上分别约快 88 倍和 42 倍。单家搜索原先没有多家材料商重复扫描的成本，结果基本持平，不将这项小幅变化视为显著收益。

计时仅覆盖 `Core::request`（包含返回 JSON 值的构造），不包含夹具创建、最终 JSON 编码、CLI/Tauri IPC、页面渲染或桌面启动。缓存已预热；未测冷盘缓存、峰值工作集或整机启动速度。付款节点密集场景还有独立的逐节点读取成本，本轮不宣称这些场景达到相同结果。

三条路径的完整响应已经逐字段比较一致，未归一化字段。固定的夹具创建时间保证时间戳也可精确比较。原始本机证据位于已忽略的测试目录：

- [优化前的全部样本与响应](<../test-results/rust-supplier-optimization/before.json>)
- [优化后的全部样本与响应](<../test-results/rust-supplier-optimization/after.json>)
- [完整响应比较及收益计算](<../test-results/rust-supplier-optimization/comparison.json>)

## 回归与复现

[业务回归测试](<../src-tauri/crates/workbench-core/tests/supplier_balances.rs>) 覆盖列表与单家详情一致、排序与零余额、组合筛选、显式归属及合同回退、退款、筛选内外坏金额、安全整数精确边界、仅应付差额越界，以及中间越界后被退款抵消的情况。新增测试只使用内存数据库和临时附件目录。

[可复现大账本基准](<../src-tauri/crates/workbench-core/tests/supplier_aggregation.rs>) 默认忽略，不给常规测试增加耗时。准备好项目 Rust/MSVC 环境后，从仓库根目录执行：

```powershell
$env:WORKBENCH_SUPPLIER_BENCHMARK_OUTPUT = "$PWD\test-results\rust-supplier-optimization\current.json"
cargo test --manifest-path src-tauri/Cargo.toml -p workbench-core --locked --release --test supplier_aggregation -- --ignored --nocapture
```

测试自行新建并清理临时账本，不接受生产账本路径。环境变量只指定可选的 JSON 证据输出位置。项目独立工具链通过 [构建环境脚本](<../scripts/rust-environment.mjs>) 配置；本次测量使用该环境，未修改系统 PATH 或注册表。

常规检查入口仍为 `pnpm rust:test`、`pnpm rust:check`、`pnpm rust:core` 和 `pnpm test:rust:compat --exe <新构建的核心CLI>`。本机已通过工作区 63 项测试（桌面层 31 项、核心层 32 项）、工作区及测试目标编译检查，并重新构建核心 CLI；手动 release 基准另通过 1 项。兼容验证使用新建隔离账本，不启动 Electron 桌面程序。

本机首次兼容验证因现有 `better-sqlite3` 原生模块使用 Node 22 的 ABI，而默认测试运行时为 Node 24，未能开始响应对照。随后准备了仅供测试使用的便携 Node 22.14.0，归档 SHA-256 与 [Node 官方校验清单](<https://nodejs.org/dist/v22.14.0/SHASUMS256.txt>) 一致；未修改系统 Node、系统配置或项目原生模块。系统临时目录创建遇到权限错误后，将测试进程的 `TEMP` / `TMP` 指向工作区中新建的专用隔离目录；最终 [119 个请求的 Node/Rust 完整响应对照全部通过](<../test-results/rust-supplier-optimization/compat/run-bOji9I/report.json>)，仅归一化创建和更新时间戳，Rust CLI 已实际执行。

批量读取改变了异常发现顺序：如果多家材料商同时存在汇总越界和损坏的存储金额，可能先返回 500 存储异常，而旧逐家实现先返回 409 汇总越界。两种异常仍会拦截结果，不返回不安全金额；正常夹具的完整结果一致。

## 后续可独立处理的项目

前端首页速查还会单独请求材料商列表，而 `/dashboard` 返回的材料商数组没有当前界面消费者。可在保留默认响应的基础上增加精简参数，消除这份重复计算和传输。保存报价也会触发全局缓存失效，可进一步按受影响资源刷新。两项本轮均保留现状，避免扩大接口和缓存改动范围。
