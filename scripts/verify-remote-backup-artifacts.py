#!/usr/bin/env python3
"""Independently verify emitted ZIPs with Python's standard ZIP and SQLite readers."""
from contextlib import closing
import hashlib
import json
import sqlite3
import sys
import tempfile
import zipfile
from pathlib import Path

root = Path(sys.argv[1]).resolve()
assert root.is_dir() and root.name.startswith('preview-'), 'Only isolated preview artifacts are accepted'
archives = sorted((root / 'remote-objects').glob('*/*.zip'))
assert archives, 'No remotely uploaded artifacts'
evidence = []
for archive in archives:
    with zipfile.ZipFile(archive) as zipped:
        assert zipped.testzip() is None, f'ZIP CRC failure: {archive.name}'
        names = zipped.namelist()
        assert len(set(names)) == len(names), 'Duplicate entries'
        assert 'uploads/' in names
        assert all(not name.startswith('/') and '..' not in name.split('/') and '\\' not in name for name in names)
        manifest = json.loads(zipped.read('backup-manifest.json'))
        assert manifest['format'] == 'engineering-workbench-backup' and manifest['formatVersion'] == 1
        assert set(names) == {'backup-manifest.json', 'uploads/', *manifest['files']}
        for name, details in manifest['files'].items():
            content = zipped.read(name)
            assert len(content) == details['bytes']
            assert hashlib.sha256(content).hexdigest().upper() == details['sha256'].upper(), name
        with tempfile.TemporaryDirectory(prefix='remote-zip-check-') as temporary:
            snapshot = Path(temporary) / 'snapshot.sqlite'
            snapshot.write_bytes(zipped.read('workbench.sqlite'))
            with closing(sqlite3.connect(f'{snapshot.as_uri()}?mode=ro&immutable=1', uri=True)) as db:
                assert db.execute('PRAGMA integrity_check').fetchone() == ('ok',)
                assert db.execute('PRAGMA foreign_key_check').fetchall() == []
                assert db.execute('PRAGMA journal_mode').fetchone()[0] == 'delete'
                project_names = [row[0] for row in db.execute('SELECT name FROM projects')]
                assert len(project_names) == 1 and '独立账套' in project_names[0]
                assert db.execute('SELECT count(*) FROM transactions').fetchone()[0] == 1
                references = db.execute("SELECT voucher_url FROM transactions WHERE voucher_url IS NOT NULL AND voucher_url<>'' UNION SELECT attachment_url FROM contracts WHERE attachment_url IS NOT NULL AND attachment_url<>''").fetchall()
                for (reference,) in references:
                    assert reference.startswith('/uploads/') and reference[1:] in manifest['files']
                    assert zipped.read(reference[1:]).startswith(b'\x89PNG\r\n\x1a\n')
        for name in names:
            assert 'remote-backup-settings' not in name and not name.endswith(('-wal', '-shm'))
        evidence.append({'file': str(archive), 'provider': archive.parent.name, 'bytes': archive.stat().st_size, 'sha256': hashlib.file_digest(archive.open('rb'), 'sha256').hexdigest(), 'projects': project_names, 'crc': 'ok', 'sqliteIntegrity': 'ok', 'foreignKeys': 'ok', 'manifestHashes': 'ok', 'attachmentReferences': 'ok'})
output = root / 'archive-verification.json'
output.write_text(json.dumps({'ok': True, 'archives': evidence}, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps({'ok': True, 'verifiedArchives': len(evidence), 'evidence': str(output)}, ensure_ascii=False))
