import { existsSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Use a normal developer toolchain, or this machine's isolated archive toolchain.
 * Nothing is written to the user's PATH, registry, or production data directory. */
export function rustEnvironment(base = process.env) {
  const env = { ...base };
  const toolRoot = env.WORKBENCH_TOOLCHAIN_ROOT ?? 'F:\\EngineeringWorkbench-Toolchain';
  const cargoBin = join(toolRoot, 'cargo', 'bin');
  const vc = join(toolRoot, 'native', 'VC', 'Tools', 'MSVC', '14.44.35207');
  const sdk = join(toolRoot, 'sdk', 'c');
  const sdkVersion = '10.0.26100.0';
  const paths = [dirname(process.execPath)];
  if (existsSync(join(cargoBin, 'cargo.exe'))) {
    env.CARGO_HOME ??= join(toolRoot, 'cargo');
    env.RUSTUP_HOME ??= join(toolRoot, 'rustup');
    paths.push(cargoBin, join(env.RUSTUP_HOME, 'toolchains', 'stable-x86_64-pc-windows-msvc', 'bin'));
    env.CARGO_TARGET_DIR ??= 'F:\\EngineeringWorkbench-Rust-Build\\target';
  }
  if (process.platform === 'win32' && existsSync(join(vc, 'bin', 'Hostx64', 'x64', 'cl.exe'))) {
    const bin = join(vc, 'bin', 'Hostx64', 'x64');
    paths.push(bin, join(sdk, 'bin', sdkVersion, 'x64'));
    env.INCLUDE = [join(vc, 'include'), ...['ucrt', 'shared', 'um', 'winrt'].map(name => join(sdk, 'Include', sdkVersion, name)), env.INCLUDE].filter(Boolean).join(';');
    env.LIB = [join(vc, 'lib', 'x64'), join(sdk, 'ucrt', 'x64'), join(sdk, 'um', 'x64'), env.LIB].filter(Boolean).join(';');
    env.CC ??= join(bin, 'cl.exe');
    env.CXX ??= env.CC;
    env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER ??= join(bin, 'link.exe');
    env.VCToolsInstallDir ??= vc + '\\';
    env.WindowsSdkDir ??= sdk + '\\';
    env.WindowsSDKVersion ??= sdkVersion + '\\';
  }
  env.Path = [...paths, env.Path ?? env.PATH ?? ''].join(delimiter);
  delete env.PATH;
  env.CARGO_HTTP_MULTIPLEXING ??= 'false';
  env.CARGO_HTTP_TIMEOUT ??= '120';
  env.CARGO_NET_RETRY ??= '3';
  return env;
}
