#!/usr/bin/env python3
"""Build and actually verify the 1.1.1 portable ZIP without touching installers."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import stat
import subprocess
import sys
import tempfile
import time
import traceback
import zipfile
from datetime import datetime, timezone

VERSION = '1.1.1'
EXPECTED_COUNT = 51
EXPECTED_BYTES = 423_029_162
PROJECT = Path(__file__).resolve().parents[1]
PAYLOAD = PROJECT / 'release' / 'win-unpacked'
RELEASE = Path('F:/EngineeringWorkbench-Releases') / VERSION
VERIFICATION_PARENT = Path('F:/EngineeringWorkbench-Installer-Verification') / '\u514d\u5b89\u88c5\u7248\u9a8c\u6536'
ROOT_NAME = 'EngineeringWorkbench-' + VERSION
EXTRACTED = VERIFICATION_PARENT / ROOT_NAME
PROFILE = VERIFICATION_PARENT / 'portable-verification-profile'
ZIP_NAME = '\u5de5\u7a0b\u5de5\u4f5c\u53f0-' + VERSION + '-x64-\u514d\u5b89\u88c5.zip'
ZIP_PATH = RELEASE / ZIP_NAME
CHECKSUM_PATH = RELEASE / (ZIP_NAME + '.sha256')
MANIFEST_PATH = RELEASE / 'portable-manifest.json'
REPORT_PATH = PROJECT / 'artifacts' / 'portable-verification.json'
HELPER_PATH = PROJECT / 'artifacts' / 'verify-portable.ps1'
APP_NAME = '\u5de5\u7a0b\u5de5\u4f5c\u53f0.exe'
README_NAME = '\u4f7f\u7528\u8bf4\u660e.txt'
LAUNCHER_NAME = 'Start-Workbench.cmd'
CHUNK = 4 * 1024 * 1024

LAUNCHER = (
    '@echo off\r\n'
    'setlocal\r\n'
    'set "WORKBENCH_DATA_DIR=%~dp0data"\r\n'
    'set "WORKBENCH_DISABLE_LEGACY_MIGRATION=1"\r\n'
    'set "ELECTRON_RUN_AS_NODE="\r\n'
    'set "NODE_OPTIONS="\r\n'
    'for %%F in ("%~dp0*.exe") do (\r\n'
    '  start "" /d "%~dp0" "%%~fF"\r\n'
    '  exit /b 0\r\n'
    ')\r\n'
    'echo ERROR: Application executable not found.\r\n'
    'exit /b 1\r\n'
).encode('ascii')

INSTRUCTIONS = '''工程工作台 1.1.1 x64 免安装版

1. 将整个 ZIP 解压到有写入权限的普通目录；不要直接在压缩包内运行。
2. 双击 Start-Workbench.cmd 启动。请始终使用此入口，以启用便携数据目录与环境隔离。
3. 账本和附件保存在 data 目录，手动备份保存在您选择的位置，请另行保管。
   账本文件为 data\\workbench.sqlite。关闭软件后，完整移动或备份整个解压目录，数据即可随之移动；不要只复制 EXE。
4. 本版默认不读取、迁移或复制原安装版的旧账本。首次启动会建立全新账本。
   如需迁移，请先在旧版中导出备份。恢复时，先完整退出旧版和便携版程序，并将当前便携版 data 目录另行留存；
   再将所选备份同一时间点的 workbench.sqlite 和 uploads/ 复制到便携版 data 目录。
   不要在运行中替换文件，也不要合并不同时间点的数据库与附件。恢复需手动复制文件，没有恢复向导。
5. 升级或移动前先关闭所有窗口并备份 data。不要用空白 data 覆盖已有账本。

此包无需安装，不会创建桌面或开始菜单快捷方式。Windows 系统组件和显卡驱动仍由系统提供。
'''.replace('\n', '\r\n').encode('utf-8-sig')


def now() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec='seconds')


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(CHUNK), b''):
            digest.update(chunk)
    return digest.hexdigest()


def atomic_bytes(path: Path, content: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix='.' + path.name + '.', suffix='.tmp', dir=path.parent, delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        temporary = None
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()


def atomic_json(path: Path, value: dict) -> None:
    atomic_bytes(path, (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode('utf-8'))


def announce(phase: str, **values) -> None:
    print(json.dumps({'phase': phase, **values}, ensure_ascii=True), flush=True)


def zip_info(relative: str, mtime: float | None = None) -> zipfile.ZipInfo:
    stamp = time.localtime(mtime if mtime is not None else time.time())[:6]
    if stamp[0] < 1980:
        stamp = (1980, 1, 1, 0, 0, 0)
    info = zipfile.ZipInfo(ROOT_NAME + '/' + relative, date_time=stamp)
    info.create_system = 0
    info.external_attr = 0x20  # DOS archive flag only: no NTFS security descriptor.
    info.compress_type = zipfile.ZIP_DEFLATED
    return info


def source_inventory() -> list[dict]:
    if json.loads((PROJECT / 'package.json').read_text(encoding='utf-8-sig'))['version'] != VERSION:
        raise RuntimeError('Source package version is not ' + VERSION)
    if not PAYLOAD.is_dir():
        raise RuntimeError('Payload directory missing')
    entries = []
    forbidden_parts = {'data', 'userdata', 'user-data', 'appdata', 'backups', 'backup', 'uploads'}
    forbidden_suffixes = ('.db', '.sqlite', '.sqlite3', '.db-wal', '.db-shm', '.sqlite-wal', '.sqlite-shm', '.sqlite3-wal', '.sqlite3-shm', '.sqlite-journal', '.db-journal', '.zip', '.7z', '.nsi', '.nsis', '.bak')
    for path in sorted(PAYLOAD.rglob('*'), key=lambda p: p.relative_to(PAYLOAD).as_posix().casefold()):
        details = path.lstat()
        relative = path.relative_to(PAYLOAD).as_posix()
        if stat.S_ISLNK(details.st_mode) or getattr(details, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise RuntimeError('Refusing reparse point: ' + relative)
        if any(part.casefold() in forbidden_parts for part in path.relative_to(PAYLOAD).parts):
            raise RuntimeError('Refusing possible production data: ' + relative)
        if path.is_dir():
            continue
        if not path.is_file() or path.name.casefold().endswith(forbidden_suffixes):
            raise RuntimeError('Refusing unexpected payload file: ' + relative)
        if path.suffix.casefold() == '.exe' and relative not in {APP_NAME, 'resources/runtime/node.exe'}:
            raise RuntimeError('Refusing installer or unexpected executable: ' + relative)
        entries.append({'path': relative, 'bytes': details.st_size, 'sha256': sha256_file(path), '_mtime_ns': details.st_mtime_ns, '_mtime': details.st_mtime})
    if len(entries) != EXPECTED_COUNT or sum(item['bytes'] for item in entries) != EXPECTED_BYTES:
        raise RuntimeError('Payload does not match the required 51-file/423029162-byte baseline')
    root_exes = [item['path'] for item in entries if '/' not in item['path'] and item['path'].casefold().endswith('.exe')]
    if root_exes != [APP_NAME]:
        raise RuntimeError('Expected one root application executable')
    return entries


def build_zip(entries: list[dict]) -> None:
    RELEASE.mkdir(parents=True, exist_ok=True)
    if any(path.exists() for path in (ZIP_PATH, CHECKSUM_PATH, MANIFEST_PATH)):
        raise RuntimeError('Portable release destination already contains a deliverable; refusing replacement')
    if EXTRACTED.exists() or PROFILE.exists():
        raise RuntimeError('Portable verification target/profile must be fresh')
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix='.portable-1.1.1-', suffix='.zip.tmp', dir=RELEASE, delete=False) as stream:
            temporary = Path(stream.name)
        with zipfile.ZipFile(temporary, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as archive:
            for entry in entries:
                source = PAYLOAD / PurePosixPath(entry['path'])
                digest = hashlib.sha256()
                copied = 0
                with source.open('rb') as original, archive.open(zip_info(entry['path'], entry['_mtime']), 'w', force_zip64=True) as compressed:
                    for chunk in iter(lambda: original.read(CHUNK), b''):
                        copied += len(chunk)
                        digest.update(chunk)
                        compressed.write(chunk)
                current = source.stat()
                if copied != entry['bytes'] or digest.hexdigest() != entry['sha256'] or current.st_mtime_ns != entry['_mtime_ns']:
                    raise RuntimeError('Source changed while writing ZIP: ' + entry['path'])
            archive.writestr(zip_info(LAUNCHER_NAME), LAUNCHER, compresslevel=6)
            archive.writestr(zip_info(README_NAME), INSTRUCTIONS, compresslevel=6)
        with temporary.open('r+b') as stream:
            os.fsync(stream.fileno())
        os.replace(temporary, ZIP_PATH)
        temporary = None
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()


def extract_and_compare(entries: list[dict]) -> dict:
    start = time.perf_counter()
    expected = {ROOT_NAME + '/' + item['path']: item for item in entries}
    expected[ROOT_NAME + '/' + LAUNCHER_NAME] = {'bytes': len(LAUNCHER), 'sha256': hashlib.sha256(LAUNCHER).hexdigest()}
    expected[ROOT_NAME + '/' + README_NAME] = {'bytes': len(INSTRUCTIONS), 'sha256': hashlib.sha256(INSTRUCTIONS).hexdigest()}
    VERIFICATION_PARENT.mkdir(parents=True, exist_ok=True)
    if EXTRACTED.exists():
        raise RuntimeError('Extraction target is not fresh')
    with zipfile.ZipFile(ZIP_PATH, 'r') as archive:
        names = archive.namelist()
        if len(names) != len(set(names)) or set(names) != set(expected):
            raise RuntimeError('ZIP entries are missing, duplicated or unexpected')
        for info in archive.infolist():
            relative = PurePosixPath(info.filename)
            if relative.is_absolute() or '..' in relative.parts or relative.parts[0] != ROOT_NAME:
                raise RuntimeError('Unsafe ZIP path: ' + info.filename)
            if info.create_system != 0 or info.extra:
                raise RuntimeError('Unexpected ZIP security/extra metadata')
            if info.file_size != expected[info.filename]['bytes']:
                raise RuntimeError('ZIP size mismatch: ' + info.filename)
        archive.extractall(VERIFICATION_PARENT)
    matches = []
    for entry in entries:
        extracted = EXTRACTED / PurePosixPath(entry['path'])
        if extracted.stat().st_size != entry['bytes'] or sha256_file(extracted) != entry['sha256']:
            raise RuntimeError('Extracted payload hash mismatch: ' + entry['path'])
        matches.append(entry['path'])
    if (EXTRACTED / LAUNCHER_NAME).read_bytes() != LAUNCHER or (EXTRACTED / README_NAME).read_bytes() != INSTRUCTIONS:
        raise RuntimeError('Portable launcher/instructions mismatch')
    if len(list(EXTRACTED.rglob('*'))) < len(expected):
        raise RuntimeError('Incomplete extraction')
    actual_files = {p.relative_to(EXTRACTED).as_posix() for p in EXTRACTED.rglob('*') if p.is_file()}
    if actual_files != {str(PurePosixPath(name).relative_to(ROOT_NAME)) for name in expected}:
        raise RuntimeError('Unexpected extracted files')
    if (EXTRACTED / 'data').exists():
        raise RuntimeError('Data directory was unexpectedly bundled')
    return {'success': True, 'freshDirectory': str(EXTRACTED), 'matchedPayloadFiles': len(matches), 'matchedPayloadBytes': sum(item['bytes'] for item in entries), 'zipEntryCount': len(expected), 'launcherAscii': all(byte < 128 for byte in LAUNCHER), 'productionDataBundled': False, 'securityDescriptorsCopied': False, 'seconds': round(time.perf_counter() - start, 3)}


def verify_startup(profile: Path = PROFILE) -> dict:
    powershell = Path(os.environ.get('WINDIR', 'C:/Windows')) / 'System32' / 'WindowsPowerShell' / 'v1.0' / 'powershell.exe'
    command = [str(powershell), '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', str(HELPER_PATH), '-Executable', str(EXTRACTED / APP_NAME), '-Launcher', str(EXTRACTED / LAUNCHER_NAME), '-Report', str(REPORT_PATH), '-IsolatedProfile', str(profile)]
    completed = subprocess.run(command, cwd=PROJECT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=110, check=False)
    if not REPORT_PATH.is_file():
        raise RuntimeError('Startup helper produced no report: ' + completed.stderr.decode('utf-8', errors='replace')[-4000:])
    startup = json.loads(REPORT_PATH.read_text(encoding='utf-8-sig'))
    startup['helperExitCode'] = completed.returncode
    if completed.returncode != 0 or not startup.get('success'):
        startup['helperStderr'] = completed.stderr.decode('utf-8', errors='replace')[-4000:]
    return startup


def main() -> int:
    started = time.perf_counter()
    result = {'schemaVersion': 1, 'version': VERSION, 'architecture': 'x64', 'format': 'portable-zip', 'startedAt': now(), 'success': False, 'source': str(PAYLOAD), 'extractedDirectory': str(EXTRACTED)}
    manifest = None
    stage = 'source-inventory'
    try:
        entries = source_inventory()
        inventory = [{key: value for key, value in entry.items() if not key.startswith('_')} for entry in entries]
        source_hash = hashlib.sha256(json.dumps(inventory, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest()
        result['sourcePayload'] = {'version': VERSION, 'fileCount': len(entries), 'bytes': sum(item['bytes'] for item in entries), 'manifestSha256': source_hash}
        announce('source-inventory-ok', **result['sourcePayload'])
        stage = 'zip-build'
        build_started = time.perf_counter()
        build_zip(entries)
        zip_hash = sha256_file(ZIP_PATH)
        result['artifact'] = {'path': str(ZIP_PATH), 'bytes': ZIP_PATH.stat().st_size, 'sha256': zip_hash, 'checksumPath': str(CHECKSUM_PATH), 'manifestPath': str(MANIFEST_PATH), 'rootDirectory': ROOT_NAME, 'payloadFileCount': len(entries), 'totalFileCount': len(entries) + 2, 'buildSeconds': round(time.perf_counter() - build_started, 3)}
        atomic_bytes(CHECKSUM_PATH, (zip_hash + '  ' + ZIP_NAME + '\n').encode('utf-8'))
        manifest = {'schemaVersion': 1, 'product': '\u5de5\u7a0b\u5de5\u4f5c\u53f0', 'version': VERSION, 'architecture': 'x64', 'type': 'portable-zip', 'generatedAt': now(), 'artifact': result['artifact'], 'sourcePayload': {**result['sourcePayload'], 'files': inventory}, 'launcher': {'path': ROOT_NAME + '/' + LAUNCHER_NAME, 'sha256': hashlib.sha256(LAUNCHER).hexdigest(), 'ascii': True}, 'dataPolicy': {'dataDirectory': ROOT_NAME + '/data', 'legacyMigrationDisabled': True, 'productionDataIncluded': False, 'migration': 'manual-backup-restore'}, 'verification': {'status': 'pending', 'report': str(REPORT_PATH)}}
        atomic_json(MANIFEST_PATH, manifest)
        announce('zip-built', **result['artifact'])
        stage = 'extract-and-hash'
        result['extraction'] = extract_and_compare(entries)
        announce('extract-and-hash-ok', **result['extraction'])
        stage = 'actual-cmd-startup'
        result['startup'] = verify_startup()
        if not result['startup'].get('success') or result['startup']['helperExitCode'] != 0:
            raise RuntimeError(result['startup'].get('error', 'Actual startup verification failed'))
        if not (EXTRACTED / 'data' / 'workbench.sqlite').is_file():
            raise RuntimeError('Portable database missing after clean shutdown')
        result['success'] = True
        announce('actual-startup-ok', windowSeconds=result['startup']['windowSeconds'], healthStatusCode=result['startup']['healthStatusCode'], exitCode=result['startup']['exitCode'], backendStopped=result['startup']['backendStopped'])
    except Exception as error:
        result['failedStage'] = stage
        result['error'] = str(error)
        result['traceback'] = traceback.format_exc()
    finally:
        result['finishedAt'] = now()
        result['totalSeconds'] = round(time.perf_counter() - started, 3)
        atomic_json(REPORT_PATH, result)
        if manifest is not None:
            manifest['verification'] = {'status': 'passed' if result['success'] else 'failed', 'report': str(REPORT_PATH), 'finishedAt': result['finishedAt'], 'totalSeconds': result['totalSeconds']}
            if 'startup' in result:
                manifest['verification']['startup'] = result['startup']
            if 'extraction' in result:
                manifest['verification']['extraction'] = result['extraction']
            if not result['success']:
                manifest['verification']['error'] = result.get('error', 'Unknown failure')
            atomic_json(MANIFEST_PATH, manifest)
        announce('finished', success=result['success'], report=str(REPORT_PATH), totalSeconds=result['totalSeconds'], artifact=result.get('artifact'), error=result.get('error'))
    return 0 if result['success'] else 1


def retry_startup() -> int:
    """Retry only the verified release, retaining all earlier startup evidence."""
    started = time.perf_counter()
    result = json.loads(REPORT_PATH.read_text(encoding='utf-8-sig'))
    manifest = json.loads(MANIFEST_PATH.read_text(encoding='utf-8-sig'))
    previous_seconds = result.get('totalSeconds', 0)
    attempts = list(result.get('startupAttempts', []))
    if 'startup' in result:
        attempts.append(result['startup'])
    result['success'] = False
    try:
        if sha256_file(ZIP_PATH) != manifest['artifact']['sha256']:
            raise RuntimeError('Published ZIP hash changed before startup retry')
        if not EXTRACTED.exists():
            result['extraction'] = extract_and_compare(manifest['sourcePayload']['files'])
        for entry in manifest['sourcePayload']['files']:
            extracted = EXTRACTED / PurePosixPath(entry['path'])
            if extracted.stat().st_size != entry['bytes'] or sha256_file(extracted) != entry['sha256']:
                raise RuntimeError('Extracted file changed before startup retry: ' + entry['path'])
        if (EXTRACTED / LAUNCHER_NAME).read_bytes() != LAUNCHER:
            raise RuntimeError('Extracted CMD changed before retry')
        profile = VERIFICATION_PARENT / ('portable-verification-scratch-' + datetime.now().strftime('%Y%m%d-%H%M%S'))
        announce('startup-retry', exactExecutable=str(EXTRACTED / APP_NAME), previousAttempts=len(attempts), profileEnvironmentRedirected=False)
        startup = verify_startup(profile)
        result['startup'] = startup
        if not startup.get('success') or startup.get('helperExitCode') != 0:
            raise RuntimeError(startup.get('error', 'Actual CMD startup retry failed'))
        result['success'] = True
        for key in ('error', 'traceback', 'failedStage'):
            result.pop(key, None)
    except Exception as error:
        result['failedStage'] = 'actual-cmd-startup-retry'
        result['error'] = str(error)
        result['traceback'] = traceback.format_exc()
    finally:
        result['startupAttempts'] = attempts
        result['retrySeconds'] = round(time.perf_counter() - started, 3)
        result['totalSeconds'] = round(previous_seconds + result['retrySeconds'], 3)
        result['finishedAt'] = now()
        atomic_json(REPORT_PATH, result)
        manifest['verification'] = {'status': 'passed' if result['success'] else 'failed', 'report': str(REPORT_PATH), 'finishedAt': result['finishedAt'], 'totalSeconds': result['totalSeconds'], 'startup': result.get('startup'), 'extraction': result.get('extraction'), 'previousStartupAttempts': len(attempts)}
        if not result['success']:
            manifest['verification']['error'] = result.get('error')
        atomic_json(MANIFEST_PATH, manifest)
        announce('startup-retry-finished', success=result['success'], report=str(REPORT_PATH), retrySeconds=result['retrySeconds'], startup=result.get('startup'), error=result.get('error'))
    return 0 if result['success'] else 1


def revise_instructions() -> int:
    """Change only the packaged instructions and retain proven startup evidence."""
    import copy
    started = time.perf_counter()
    result = json.loads(REPORT_PATH.read_text(encoding='utf-8-sig'))
    manifest = json.loads(MANIFEST_PATH.read_text(encoding='utf-8-sig'))
    if not result.get('success') or not result.get('startup', {}).get('success') or manifest['verification']['status'] != 'passed':
        raise RuntimeError('Instructions-only revision requires existing successful startup evidence')
    startup_before = json.dumps(result['startup'], sort_keys=True, ensure_ascii=False)
    previous_artifact = dict(result['artifact'])
    if sha256_file(ZIP_PATH) != previous_artifact['sha256'] or previous_artifact['sha256'] != manifest['artifact']['sha256']:
        raise RuntimeError('Published ZIP no longer matches successful verification')
    entries = source_inventory()
    inventory = [{key: value for key, value in entry.items() if not key.startswith('_')} for entry in entries]
    if inventory != manifest['sourcePayload']['files']:
        raise RuntimeError('Payload differs from the previously launched version')
    payload = {ROOT_NAME + '/' + entry['path']: entry for entry in entries}
    launcher_entry = ROOT_NAME + '/' + LAUNCHER_NAME
    instructions_entry = ROOT_NAME + '/' + README_NAME
    expected_names = set(payload) | {launcher_entry, instructions_entry}
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix='.portable-instructions-', suffix='.zip.tmp', dir=RELEASE, delete=False) as stream:
            temporary = Path(stream.name)
        with zipfile.ZipFile(ZIP_PATH, 'r') as previous:
            previous_names = previous.namelist()
            if len(previous_names) != 53 or set(previous_names) != expected_names:
                raise RuntimeError('Original ZIP entries differ from expected payload/launcher/instructions')
            if previous.read(launcher_entry) != LAUNCHER:
                raise RuntimeError('Original launcher differs from launch-validated CMD')
            previous_instructions = previous.read(instructions_entry)
            if previous_instructions == INSTRUCTIONS:
                raise RuntimeError('Requested instructions revision is already present')
            if previous.testzip() is not None:
                raise RuntimeError('Original ZIP CRC validation failed')
            original_crc = {item.filename: item.CRC for item in previous.infolist()}
            with zipfile.ZipFile(temporary, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as rebuilt:
                for original_info in previous.infolist():
                    info = copy.copy(original_info)
                    info._compresslevel = 6
                    if info.filename in payload:
                        entry = payload[info.filename]
                        digest = hashlib.sha256()
                        copied = 0
                        with (PAYLOAD / PurePosixPath(entry['path'])).open('rb') as source, rebuilt.open(info, 'w', force_zip64=True) as compressed:
                            for chunk in iter(lambda: source.read(CHUNK), b''):
                                compressed.write(chunk)
                                digest.update(chunk)
                                copied += len(chunk)
                        if copied != entry['bytes'] or digest.hexdigest() != entry['sha256']:
                            raise RuntimeError('Source changed during instructions rebuild: ' + entry['path'])
                    else:
                        rebuilt.writestr(info, LAUNCHER if info.filename == launcher_entry else INSTRUCTIONS, compresslevel=6)
        with temporary.open('r+b') as stream:
            os.fsync(stream.fileno())
        with zipfile.ZipFile(temporary, 'r') as rebuilt:
            if rebuilt.namelist() != previous_names or rebuilt.testzip() is not None:
                raise RuntimeError('Rebuilt ZIP entry order/count or CRC validation failed')
            for name, entry in payload.items():
                digest = hashlib.sha256()
                total = 0
                with rebuilt.open(name) as source:
                    for chunk in iter(lambda: source.read(CHUNK), b''):
                        digest.update(chunk)
                        total += len(chunk)
                if total != entry['bytes'] or digest.hexdigest() != entry['sha256']:
                    raise RuntimeError('Rebuilt ZIP payload SHA256 mismatch: ' + name)
            if rebuilt.read(launcher_entry) != LAUNCHER or rebuilt.read(instructions_entry) != INSTRUCTIONS:
                raise RuntimeError('Rebuilt launcher/instructions mismatch')
            changed_crc_entries = [item.filename for item in rebuilt.infolist() if item.CRC != original_crc[item.filename]]
            if changed_crc_entries != [instructions_entry]:
                raise RuntimeError('More than the instructions entry changed: ' + repr(changed_crc_entries))
            for item in rebuilt.infolist():
                if item.create_system != 0 or item.extra:
                    raise RuntimeError('Unexpected security/extra metadata in rebuilt ZIP')
        new_hash = sha256_file(temporary)
        new_bytes = temporary.stat().st_size
        revision = {
            'updatedAt': now(),
            'scope': 'instructions-only',
            'changedEntries': [instructions_entry],
            'corrections': [
                'Manual backups are stored at the user-selected external location, not necessarily inside data.',
                'Recovery is manual: exit both versions, preserve current data, copy workbench.sqlite and uploads/ from one backup time point into portable data; no restore wizard.'
            ],
            'previousArtifact': {'bytes': previous_artifact['bytes'], 'sha256': previous_artifact['sha256']},
            'artifact': {'bytes': new_bytes, 'sha256': new_hash},
            'instructions': {'path': instructions_entry, 'bytes': len(INSTRUCTIONS), 'previousSha256': hashlib.sha256(previous_instructions).hexdigest(), 'sha256': hashlib.sha256(INSTRUCTIONS).hexdigest(), 'text': INSTRUCTIONS.decode('utf-8-sig')},
            'zipCrcVerified': True,
            'allPayloadSha256Verified': True,
            'unchangedPayloadFiles': len(entries),
            'unchangedPayloadBytes': sum(entry['bytes'] for entry in entries),
            'unchangedLauncherSha256': hashlib.sha256(LAUNCHER).hexdigest(),
            'unchangedEntryCount': 52,
            'startupEvidencePreserved': True,
            'startupEvidenceFinishedAt': result['startup']['finishedAt'],
            'startupEvidenceApplicability': 'All 51 payload files and the launcher match the actually launched artifact byte for byte; only the text instructions changed.',
            'applicationRelaunched': False,
            'dataDirectoriesModified': False,
            'seconds': round(time.perf_counter() - started, 3)
        }
        if json.dumps(result['startup'], sort_keys=True, ensure_ascii=False) != startup_before:
            raise RuntimeError('Original startup evidence was unexpectedly changed')
        os.replace(temporary, ZIP_PATH)
        temporary = None
        atomic_bytes(CHECKSUM_PATH, (new_hash + '  ' + ZIP_NAME + '\n').encode('utf-8'))
        artifact = {**previous_artifact, 'bytes': new_bytes, 'sha256': new_hash, 'instructionsRevisionSeconds': revision['seconds']}
        result['artifact'] = artifact
        result['instructionsRevision'] = revision
        result['lastUpdatedAt'] = revision['updatedAt']
        manifest['artifact'] = artifact
        manifest['generatedAt'] = revision['updatedAt']
        manifest['instructions'] = {key: value for key, value in revision['instructions'].items() if key != 'text'}
        manifest['verification']['instructionsRevision'] = {key: value for key, value in revision.items() if key != 'instructions'}
        atomic_json(MANIFEST_PATH, manifest)
        atomic_json(REPORT_PATH, result)
        announce('instructions-revision-passed', success=result['success'], artifact=artifact, revision=revision)
        return 0
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()


if __name__ == '__main__':
    if sys.argv[1:] == ['--retry-startup']:
        sys.exit(retry_startup())
    if sys.argv[1:] == ['--revise-instructions']:
        sys.exit(revise_instructions())
    sys.exit(main())
