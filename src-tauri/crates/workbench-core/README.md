# workbench-core

同步、独立的工程工作台业务核心；不依赖 Tauri，也不启动 HTTP 服务。
桌面层应在单一工作线程或串行锁内调用 `Core`。

```rust
use serde_json::json;
use workbench_core::Core;

let mut core = Core::open("workbench.sqlite", "uploads", None)?;
let project = core.request("POST", "/projects", Some(json!({"name":"项目"})))?;
let list = core.request("GET", "/transactions?page=1&page_size=50", None)?;
# Ok::<(), workbench_core::CoreError>(())
```

- `Core::open(db_path, upload_dir, today_override)`：启用外键、WAL 与 5 秒 busy timeout；旧 schema 0/1/2 迁移至 3。读取到未来 schema 时，在任何 schema/PRAGMA 写入前返回 409。
- `Core::request(method, path, body)`：仅接受 GET/POST/PUT/DELETE；路径不含 `/api`；删除成功返回 JSON null。
- `Core::connection()`：供桌面备份、测试与只读诊断使用。调用方负责避免绕过业务约束。
- `Core::upload_dir()`、`save_upload()`、`check_upload_reference()`：供附件传输层共享文件校验。文件传输和桌面原始请求体由适配层负责。
- `CoreError` 序列化为 `{status,error,details?}`，无明细时省略 `details`，与原 Node 错误响应一致；金额以整数分表示，汇总使用 i128，并在 JSON 输出时校验 JavaScript 安全整数范围。
- 未覆盖的业务日期取 Asia/Shanghai 当前日期；`today_override` 为严格 YYYY-MM-DD，仅影响业务日期计算。

JSON 行 CLI：

```text
cargo run --manifest-path src-tauri/Cargo.toml -p workbench-core --bin workbench-core-cli -- --db <database-path> --uploads <upload-directory> --today 2026-12-02
```

标准输入每行一个请求：

```json
{"id":1,"method":"POST","path":"/projects","body":{"name":"项目"}}
{"id":2,"method":"GET","path":"/projects"}
```

标准输出每行保留请求 `id`，成功为 `{id,ok:true,data}`，失败为 `{id,ok:false,error:{status,error,details}}`。诊断仅写标准错误。

测试：

```text
cargo test --manifest-path src-tauri/Cargo.toml -p workbench-core
node --import tsx src-tauri/crates/workbench-core/tests/generate-validation-fixtures.mjs
```

Rust 测试只创建内存数据库和临时目录；固定校验样例由现有 Node/Zod 校验器生成，不读取业务数据库。

材料商汇总使用批量逐行读取，保持整数精度和筛选语义。[大账本基准](<tests/supplier_aggregation.rs>) 默认忽略，需显式以 release 模式执行；同机前后数据、完整响应比较及复现方法见 [查询优化记录](<../../../docs/RUST-SUPPLIER-OPTIMIZATION.md>)。
