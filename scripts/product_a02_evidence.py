#!/usr/bin/env python3
"""Bounded product A-02 execution and private evidence (not MiniTest/A-01)."""
import json
import os
from pathlib import Path
import subprocess
import sys
import toolchain_selftest_evidence as evidence

ROOT = Path(__file__).resolve().parents[1]
PREFIX = '.remote-session/evidence/product-a02'
NAMES = ('metadata.json', 'cli.log', 'stderr.log', 'run.log', 'events.jsonl', 'cleanup.log')
PASS_LINE = '[PASS] A-02: Cancel returned void, idle, active WAV removed and no data in observation window'


def folder_path():
    return Path(os.environ['RUNNER_TEMP']) / 'vivian-a02-evidence'


def verify_log(log):
    lines = log.splitlines()
    for line in (PASS_LINE, '[TEST_CASE] A-02 selected=true', '[TEST_CASE] A-01 selected=false',
                 '[CLEANUP] platform=android status=PASS', '[SESSION_RESULT] platform=android status=PASS exitCode=0'):
        evidence.require(lines.count(line) == 1)


def collect(root, folder):
    evidence.require(os.environ.get('GITHUB_ACTIONS') == 'true' and sys.platform == 'linux')
    sha = evidence.identity(root)
    folder.mkdir(mode=0o700)
    status, rc = 'FAIL', 1
    base = root / 'test/reports/android'
    log = base / 'run.log'
    try:
        evidence.require(not base.is_symlink() and not log.exists() and not log.is_symlink())
        evidence.require(not list(base.glob('a02-*')))
        env = {k: v for k, v in os.environ.items() if k not in
               ('GH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_PAT', 'GH_ENTERPRISE_TOKEN', 'VIVIAN_TEST_TARGET', 'VIVIAN_BUILD_REUSE')}
        cfg = subprocess.run(['node', 'test/run.ts', 'config'], cwd=root, env=env,
                             capture_output=True, check=True, timeout=30)
        config = json.loads(cfg.stdout)
        evidence.require(config['fast'] is False and config['verbose'] is False)
        with (folder / 'cli.log').open('xb') as out, (folder / 'stderr.log').open('xb') as err:
            rc = subprocess.run(['./run', 'test', 'android', '--test', 'A-02'], cwd=root,
                                env=env, stdout=out, stderr=err, check=False).returncode
        evidence.require(rc == 0)
        verify_log(evidence.regular(log).decode('utf8'))
        reports = list(base.glob('a02-*'))
        evidence.require(len(reports) == 1 and reports[0].is_dir() and not reports[0].is_symlink())
        event_path = reports[0] / 'events.jsonl'
        evidence.regular(event_path)
        check = """import fs from 'node:fs';import {verifyCancel} from './test/tests/a02.ts';
const raw=fs.readFileSync(process.argv[1],'utf8');
if(!raw.endsWith('\\n'))throw Error('incomplete event stream');
const events=raw.trimEnd().split('\\n').map(JSON.parse);
if(events.filter(e=>e.event==='ready').length!==1||!events.every(e=>typeof e.event==='string'&&Number.isFinite(e.at)))throw Error('invalid evidence');
verifyCancel(events);"""
        subprocess.run(['node', '--experimental-strip-types', '--input-type=module', '-e', check, str(event_path)],
                       cwd=root, env=env, capture_output=True, check=True, timeout=30)
        evidence.require(evidence.identity(root) == sha)
        status = 'PASS'
    except Exception:
        status = 'FAIL'
    finally:
        try:
            if log.is_file() and not log.is_symlink():
                (folder / 'run.log').write_bytes(evidence.regular(log))
            reports = list(base.glob('a02-*'))
            if len(reports) == 1 and reports[0].is_dir() and not reports[0].is_symlink():
                p = reports[0] / 'events.jsonl'
                if p.is_file() and not p.is_symlink():
                    (folder / 'events.jsonl').write_bytes(evidence.regular(p))
        except Exception:
            status = 'FAIL'
        (folder / 'metadata.json').write_text(json.dumps({
            'schema': 1, 'source_sha': sha, 'host': 'linux', 'target': 'android',
            'case': 'A-02', 'child_exit': rc, 'verified_status': status,
            'acoustic_status': 'NOT_APPLICABLE_CANCEL', 'observation': 'bounded post-Cancel window'}, sort_keys=True))
    return status


def main():
    try:
        action, = sys.argv[1:]
        if action == 'run':
            status = collect(ROOT, folder_path())
            print('PRODUCT_A02 ' + status)
            return 0 if status == 'PASS' else 1
        if action == 'archive':
            import android_remote_session as agent
            folder = folder_path()
            complete, status = evidence.archive(agent, folder, os.environ['GITHUB_SHA'], 'linux', 'android',
                                                prefix=PREFIX, names=NAMES)
            print('PRODUCT_A02_ARCHIVE ' + ('COMPLETE' if complete else 'INCOMPLETE'))
            cleanup = evidence.regular(folder / 'cleanup.log').decode('utf8').splitlines()
            return 0 if complete and status == 'PASS' and cleanup.count('VALIDATION_RESOURCES PASS') == 1 else 1
    except Exception:
        pass
    print('PRODUCT_A02_EVIDENCE FAIL')
    return 1


if __name__ == '__main__':
    sys.exit(main())
