# 工程工作台项目约定

## 技术主线

2026-12-07，用户明确决定：“后面不用 Electron，以 Rust 为主”。后续开发、缺陷修复、性能优化、运行验收和正式交付均以 Rust/Tauri 为默认主线。

- 桌面框架使用 Tauri 2，业务逻辑与 SQLite 数据访问由 [Rust 桌面工程](<src-tauri/Cargo.toml>) 和 [workbench-core](<src-tauri/crates/workbench-core/README.md>) 承担，沿用现有 React/TypeScript 前端。
- 新功能直接实现到 Rust/Tauri 版本，无需在 Electron 版本中同步实现。
- 默认构建与发布入口为 `pnpm rust:build` 和 `pnpm rust:dist`；按改动范围使用 `pnpm rust:check`、`pnpm rust:test` 与 `pnpm test:rust:*` 进行验证。
- Electron 代码、打包脚本和旧发布物保留为历史参考与数据迁移依据。后续不默认开发、启动、打包或发布 Electron；只有用户另行明确要求时才处理 Electron 专属工作。
- Node/pnpm 继续用于前端构建、开发工具及必要的兼容验证；Rust 桌面成品不捆绑 Electron/Node 运行时。

## 数据与交付

- 保留已有安装、账本、附件、备份和历史发布物。技术主线调整不授权删除旧代码、卸载旧应用或自动搬迁业务数据。
- 所有运行测试使用隔离的新账本和独立目录，不写入用户正在使用的数据。
- 新版本交付 Windows x64 安装版和便携 ZIP，并提供 SHA-256 校验；旧版兼容与迁移按实际验证结果说明。
