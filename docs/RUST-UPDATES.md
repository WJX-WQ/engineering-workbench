# Rust/Tauri GitHub 更新与发布

适用于 `2.0.0-beta.10` 起的 Windows x64 Rust/Tauri 版本。发布仓库是 [WJX-WQ/engineering-workbench](https://github.com/WJX-WQ/engineering-workbench)，每次发布使用独立的 `v<version>` tag 和 GitHub Release。Beta 标为 prerelease；应用从 Releases 列表检查预发布版本，不能依赖会排除 prerelease 的 `/releases/latest`。

`beta.9` 及更早版本没有在线更新入口，需要手动安装新版本一次。安装版检查更新后由用户确认下载，Tauri 验证签名后启动安装器。便携版使用该版本的 portable ZIP，退出程序后手动解压更新并保留原有 `data`；不要用安装器把便携部署切换为安装版。实际安装验收必须使用隔离的新账本和目录。

## 签名与密钥

- 公钥保存在 [Tauri 配置](../src-tauri/tauri.conf.json)，构建要求 `bundle.createUpdaterArtifacts=true`。应用启用 `requireSignedVersion`，签名的 trusted comment 必须包含与清单相同的 `version:` 字段。
- 私钥只通过构建进程环境注入。不得提交到源码、发布资产、日志、构建缓存或 portable ZIP；不要在终端输出私钥内容。
- 本机 `rust:dist` 在没有显式环境密钥且不在 CI 时，可使用受保护的默认路径 `F:/EngineeringWorkbench-Secrets/engineering-workbench-updater.key`。脚本只检查路径，将路径作为环境值交给 Tauri CLI，不在 JavaScript 中读取密钥内容。该目录的访问权限及安全备份由密钥持有人管理。
- CI 禁止默认路径回退，必须将签名私钥和密码作为受保护的 CI secrets 注入。普通检查、前端编译和发布复制进程不会接收签名环境变量。
- `TAURI_SIGNING_PRIVATE_KEY` 可以是私钥值或已有私钥文件的绝对路径。也可向本项目脚本设置 `TAURI_SIGNING_PRIVATE_KEY_PATH`；脚本会将它规范化为 Tauri build/bundle 使用的 `TAURI_SIGNING_PRIVATE_KEY` 路径。不要同时设置两者。加密私钥还需设置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；缺省采用空密码，构建不会等待交互输入。
- 保留原私钥的安全备份。已安装客户端信任嵌入的公钥；随意重新生成并替换密钥会使它们无法验证后续更新。需要轮换时必须先设计兼容过渡版本。

当前锁定的 Tauri CLI `2.13.0` 已确认支持版本绑定。其 [bundle 源码](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.13.0/crates/tauri-cli/src/bundle.rs) 将应用版本传给签名函数，并允许 `TAURI_SIGNING_PRIVATE_KEY` 指向文件；[signer sign 源码](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.13.0/crates/tauri-cli/src/signer/sign.rs) 提供 `--app-version`。手动签名的正确参数是 `--app-version`，不是 `--version`。`signer sign` 使用路径时需设置 `TAURI_SIGNING_PRIVATE_KEY_PATH`（或 `--private-key-path`）；其 `TAURI_SIGNING_PRIVATE_KEY` 只接收密钥值，和 build/bundle 的路径行为不同。

例如，手动修复已生成但缺少版本绑定的 `.sig` 时，仅对当前版本的新构建操作：

```powershell
# 只设置路径，不读取或输出私钥内容。加密私钥的密码应从安全环境注入。
$env:TAURI_SIGNING_PRIVATE_KEY_PATH = 'F:/EngineeringWorkbench-Secrets/engineering-workbench-updater.key'
pnpm exec tauri signer sign --app-version 2.0.0-beta.10 'F:/EngineeringWorkbench-Rust-Build/target/release/bundle/nsis/工程工作台 Rust Beta_2.0.0-beta.10_x64-setup.exe'
Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY_PATH
```

正常 `rust:dist` 会自动签名，不需要再手动签一次。Tauri 更新签名用于验证更新包及版本，并不等同于 Windows Authenticode 代码签名。

## 构建前准备

1. 同步 [Tauri 配置](../src-tauri/tauri.conf.json)、[Cargo 包版本](../src-tauri/Cargo.toml) 和 [Cargo lock](../src-tauri/Cargo.lock) 的桌面版本，使用完整 SemVer，例如 `2.0.0-beta.10`；tag 才添加 `v` 前缀。根 npm 包仍属于历史工具链版本，不作为 Rust 更新版本源。
2. 编写该版本发布说明，例如 `docs/releases/2.0.0-beta.10.md`。发布脚本默认读取这个版本对应的文件，也可通过 `WORKBENCH_RELEASE_NOTES_FILE` 指定另一份说明。没有说明或说明为空时发布停止。
3. 为当前构建提供上述签名环境。不要在多人使用的终端或会回显环境的任务中设置密钥值。
4. 确认输出目录尚不存在。默认是 `F:/EngineeringWorkbench-Releases/<version>-rust`，可通过 `WORKBENCH_RUST_RELEASE_DIR` 指定新的绝对输出目录。历史目录不可覆盖；失败的部分输出会保留供诊断，重试时换一个新目录。
5. `pub_date` 默认为生成交付物时的 UTC 时间。需要固定发布时间时提前设置 RFC3339 格式的 `WORKBENCH_RELEASE_PUB_DATE`，例如 `2026-12-10T06:00:00Z`。

```powershell
# 只做检查和编译 EXE，不生成安装器或发布目录，不需要更新签名密钥。
pnpm rust:check
node --test scripts/rust-release.test.mjs
pnpm rust:build

# 协调好构建目录使用权并准备好发布说明和签名环境后再执行。
pnpm rust:dist
```

`rust:dist` 先检查签名环境，再执行前端检查、Vite 构建、Tauri NSIS 打包及签名，最后运行 [发布脚本](../scripts/publish-rust.mjs)。`node scripts/rust-task.mjs bundle` 只打包已有 EXE，要求显式注入签名环境，不使用默认密钥路径。`pnpm rust:publish` 只复制和整理已经构建并签名的当前版本，不做编译，也不读取私钥。

发布脚本在创建输出目录前，使用配置中的公钥验证安装包内容签名和 trusted comment 的全局签名，再比较签名绑定版本与配置版本。缺少 `.sig`、错用密钥、包被修改、未绑定版本或绑定版本不同都会停止，不能靠修改 `latest.json` 绕过。

## 交付目录与 GitHub 资产

本地保留原有中文安装器、便携 ZIP、两份 SHA-256、`portable/`、使用说明和 `release-manifest.json`，另有中文安装器对应的 `.exe.sig` 与 `latest.json`。`github/` 目录提供可直接上传的英文资产；其中安装器和 ZIP 与中文文件字节完全相同，映射及 SHA-256 记录在发布清单中。

以 `2.0.0-beta.10` 为例，版本 Release 必须包含以下资产，名称和大小写均保持一致：

| GitHub 资产 | 用途 |
| --- | --- |
| `engineering-workbench-rust-2.0.0-beta.10-windows-x64-setup.exe` | 安装版更新包 |
| `engineering-workbench-rust-2.0.0-beta.10-windows-x64-setup.exe.sig` | Tauri Base64 签名；必须与清单中的 signature 一致 |
| `engineering-workbench-rust-2.0.0-beta.10-windows-x64-portable.zip` | 便携版完整程序包 |
| `latest.json` | 当前版本的 Tauri 更新元数据 |
| `engineering-workbench-rust-2.0.0-beta.10-windows-x64-setup.exe.sha256` | 安装包 SHA-256 |
| `engineering-workbench-rust-2.0.0-beta.10-windows-x64-portable.zip.sha256` | 便携 ZIP SHA-256 |
| `release-manifest.json` | 大小、哈希、本地/英文名称映射、便携载荷与签名版本 |

每个 Release 都有自己的 `latest.json`，内容指向自身 tag 下的安装器，不能在历史 Release 中覆盖为新版本。结构如下（示例 signature 为占位符，真实值由脚本从 `.sig` 写入）：

```json
{
  "version": "2.0.0-beta.10",
  "notes": "该版本更新说明",
  "pub_date": "2026-12-10T06:00:00.000Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "<安装包 .sig 的完整 Base64 内容>",
      "url": "https://github.com/WJX-WQ/engineering-workbench/releases/download/v2.0.0-beta.10/engineering-workbench-rust-2.0.0-beta.10-windows-x64-setup.exe"
    }
  }
}
```

## 验证与上传

构建完成后先运行离线交付检查；它不会启动程序、安装或写注册表，但会在 `test-results/rust-release/` 中创建新的证据目录、解包并读取版本资源：

```powershell
node scripts/verify-rust-release.mjs --release 'F:/EngineeringWorkbench-Releases/2.0.0-beta.10-rust'
```

检查涵盖中文成品、便携清单和纯净载荷、PE 架构/版本、NSIS 内容、英文资产逐字节映射、两组 SHA-256、`latest.json`、签名内容及签名绑定版本。测试辅助程序验证使用上游公开签名向量，不访问本机私钥或创建实际发布物。便携运行验收继续使用原有隔离目录约束，不能直接运行已有用户安装或历史交付目录中的程序。

上传由发布负责人完成；这些脚本不会访问 GitHub、更改 tag 或自动发布 Release：

1. 将已审查代码通过仓库要求的检查合入主线，为对应提交创建 `v<version>` tag。
2. 创建 draft Release；Beta 勾选 prerelease，填写与本次成品一致的发布说明。
3. 上传本次输出 `github/` 中的全部七个文件。不要把私钥、业务 `data`、WebView2 缓存、测试账本或源构建目录一并上传。
4. 按 GitHub 返回的 asset size/digest 校验上传结果；需要重新上传时保留不可变版本原则，在发布前完成修正。
5. 资产齐全且验证完成后发布 draft，使用 Releases API 确认版本、prerelease 标志、英文文件名和下载地址。用隔离环境检查应用能发现该版本及正确说明。

应用发现逻辑还需自行验证所选版本、仓库、平台和资产 URL；本地生成的清单不代替运行时验证。完整的在线安装验收需要可用的新版本 Release、信任同一公钥的旧测试安装和隔离数据，在发布负责人协调后执行。
