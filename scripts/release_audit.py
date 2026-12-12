"""Fail closed release content audit; findings never echo secret values."""
import argparse
import os
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
SKIP = {'.git', '.internal-docs', 'node_modules', '__pycache__', '.pytest_cache'}
BINARY = {'.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.woff', '.woff2', '.ttf', '.eot', '.pdf', '.db', '.sqlite', '.sqlite3', '.pyc', '.exe', '.dll', '.zip', '.pyd'}
FORBIDDEN_FILENAMES = {'profile-deletion-identity.json'}
LITERALS = {
    'private-service-port': ['127.0.0.1:' + str(p) for p in (3425, 1933, 8317)],
    'private-service-config': ['ov-' + 'tcm.conf'],
    'private-service-client': ['OpenViking' + 'Client'],
    'commercial-asset': ['prescription_' + 'formulas_normalized.jsonl', 'cpm_' + 'products_normalized.jsonl', '03_' + '资料区'],
}
SECRETS = [('api-key', re.compile('sk' + r'-[A-Za-z0-9]{20,}')), ('bearer-token', re.compile('Bearer' + r' [A-Za-z0-9._-]{20,}'))]


def placeholder(value):
    token = value.split(' ', 1)[-1].removeprefix('sk' + '-')
    return token.lower().startswith(('your_api_key', 'your_token', 'placeholder', 'example', 'replace_me')) or (len(set(token.lower())) == 1 and token[0].lower() == 'x')


def audit(target):
    findings = []
    for base, dirs, files in os.walk(target, followlinks=False):
        dirs[:] = sorted(
            d for d in dirs
            if d not in SKIP
            and not (Path(base) / d).is_symlink()
            and not str((Path(base) / d).relative_to(target)).replace('\\', '/') == 'data/config/generations'
        )
        for name in sorted(files):
            path = Path(base) / name
            if path.is_symlink():
                continue
            label = str(path.relative_to(target))
            if name in FORBIDDEN_FILENAMES and not label.replace('\\', '/').startswith('data/config/'):
                findings.append((label, 0, 'runtime-identity-secret'))
            for rule, values in LITERALS.items():
                if any(value in label for value in values):
                    findings.append((label, 0, rule))
            if path.suffix.lower() in BINARY:
                continue
            try:
                raw = path.read_bytes()
                if b'\x00' in raw:
                    continue
                text = raw.decode('utf-8-sig')
            except UnicodeDecodeError:
                continue
            except OSError:
                findings.append((label, 0, 'unreadable-file'))
                continue
            for number, line in enumerate(text.splitlines(), 1):
                for rule, values in LITERALS.items():
                    if any(value in line for value in values):
                        findings.append((label, number, rule))
                for rule, pattern in SECRETS:
                    if any(not placeholder(m.group()) for m in pattern.finditer(line)):
                        findings.append((label, number, rule))
    return findings


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', type=Path, default=ROOT)
    args = parser.parse_args(argv)
    if not args.target.is_dir():
        parser.error('target must be an existing directory')
    findings = audit(args.target.resolve())
    for path, line, rule in findings:
        print(f'{path}:{line}: {rule}')
    print(f'Release audit: {len(findings)} finding(s)')
    return int(bool(findings))


if __name__ == '__main__':
    raise SystemExit(main())
