#!/usr/bin/env python3
"""Minimal public-repository preflight: fail on known secret files, old identity, key patterns.

This is a heuristic check, not a substitute for reviewing every file before publishing.
"""
from pathlib import Path
import os
import re
import subprocess
import sys
import zipfile
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
BLOCK_SUFFIXES = {'.p12', '.p8', '.pem', '.key', '.jks', '.keystore', '.mobileprovision', '.provisionprofile', '.cer'}
BLOCK_FILENAMES = {'google-services.json', 'GoogleService-Info.plist', 'local.properties', 'id_rsa', 'id_ed25519'}
ALLOW_BINARY = {'.png', '.jpg', '.jpeg', '.gif', '.ico', '.jar', '.wav', '.pdf'}
# Only these reviewed native prompt sounds may bypass the unknown-binary rule.
SOUND_MP3 = {
    f'public/sounds/{name}.mp3' for name in ('start', 'stop', 'pause', 'resume', 'error')
}
SIGNATURES = [
    ('old identity', re.compile(r'(?i)(?:com[./]\x73tage[./]|\b\x73tage\d+\b|\b\x73tage_[A-Za-z0-9_]+)')),
    ('private key', re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----')),
    ('GitHub token', re.compile(r'(?:gh[pousr]_[A-Za-z0-9_]{25,}|github_pat_[A-Za-z0-9_]{25,})')),
    ('cloud token', re.compile(r'(?:AKIA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{30,})')),
    ('private path', re.compile(r'(?i)(?:/Users/[^/\n\r]+/|C:\\Users\\[^\\\n\r]+\\)')),
    ('credential assignment', re.compile(r'(?i)\b(?:password|client_secret|private_key|access_token|api_key)\s*[:=]\s*["\'](?!(?:your-|example|placeholder|\$\{))[^"\'\s]{8,}["\']')),
]
def submission_files():
    # A Git checkout contains .git metadata and may contain ignored dependencies;
    # neither belongs to the published source tree. Inspect exactly the files
    # tracked or eligible to be added, including non-ignored untracked files.
    if (ROOT / '.git').exists():
        result = subprocess.run(
            ['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
            cwd=ROOT, capture_output=True, check=True,
        )
        names = {os.fsdecode(name) for name in result.stdout.split(b'\0') if name}
        return [ROOT / name for name in sorted(names)]
    return sorted(p for p in ROOT.rglob('*') if p.is_file() and '.git' not in p.relative_to(ROOT).parts)


errors = []
checked = 0
archive_members = 0

def scan_text(label, content):
    global checked
    checked += 1
    for name, rx in SIGNATURES:
        if rx.search(content):
            errors.append((label, name))
            break

def scan_archive(path, relative):
    global archive_members
    try:
        with zipfile.ZipFile(path) as archive:
            for member in archive.infolist():
                if member.is_dir():
                    continue
                archive_members += 1
                label = relative + '!' + member.filename
                scan_text(label + ' (name)', member.filename)
                parts = Path(member.filename).parts
                suffix = Path(member.filename).suffix.lower()
                if (member.filename.startswith(('/', '\\')) or '..' in parts or
                    Path(member.filename).name in BLOCK_FILENAMES or suffix in BLOCK_SUFFIXES):
                    errors.append((label, 'unsafe or private archive member'))
                    continue
                data = archive.read(member)
                if suffix in {'.wav', '.png', '.jpeg', '.jpg', '.gif', '.ico'}:
                    continue  # Media is not a text identity scan.
                try:
                    content = data.decode('utf-8')
                except UnicodeDecodeError:
                    errors.append((label, 'unknown archive binary requires review'))
                    continue
                scan_text(label, content)
                if suffix in {'.xml', '.rels'}:
                    # Inspect joined XML text as well, including split Word runs.
                    root = ET.fromstring(content)
                    scan_text(label + ' (XML text)', ''.join(root.itertext()))
    except (OSError, ValueError, RuntimeError, zipfile.BadZipFile, ET.ParseError) as error:
        errors.append((relative, f'archive inspection failed: {error}'))

for path in submission_files():
    if not path.is_file():
        continue
    relative = path.relative_to(ROOT).as_posix()
    parts = path.relative_to(ROOT).parts
    if relative != 'scripts/public_guard.py':
        scan_text(relative + ' (name)', relative)
    if any(p in {'.git', 'node_modules', 'dist', 'build', '__pycache__', 'xcuserdata'} for p in parts):
        errors.append((relative, 'generated/private directory is inside published tree'))
        continue
    if path.name in BLOCK_FILENAMES or path.suffix.lower() in BLOCK_SUFFIXES or (path.name.startswith('.env') and path.name != '.env.example'):
        errors.append((relative, 'secret/host-specific file name'))
        continue
    if path.suffix.lower() == '.mp3' and relative not in SOUND_MP3:
        errors.append((relative, 'MP3 outside approved native prompt-sound list'))
        continue
    if relative in SOUND_MP3:
        with path.open('rb') as stream:
            header = stream.read(3)
        looks_like_mp3 = (header == b'ID3' or
                          (len(header) >= 2 and header[0] == 0xFF and (header[1] & 0xE0) == 0xE0))
        if not looks_like_mp3:
            errors.append((relative, 'approved sound path does not look like an MP3'))
        continue
    if path.suffix.lower() in {'.zip', '.docx'}:
        scan_archive(path, relative)
        continue
    if path.suffix.lower() in ALLOW_BINARY:
        continue
    try:
        content = path.read_text(encoding='utf8')
    except UnicodeDecodeError:
        errors.append((relative, 'unknown binary file requires review'))
        continue
    if relative != 'scripts/public_guard.py':
        scan_text(relative, content)

for relative, label in errors:
    print(f'BLOCK: {relative}: {label}')
if errors:
    print(f'PUBLIC_GUARD_FAIL: {len(errors)} findings, {checked} text/name checks, {archive_members} archive members')
    sys.exit(1)
print(f'PUBLIC_GUARD_PASS: {checked} text/name checks, {archive_members} archive members; heuristic check only')
