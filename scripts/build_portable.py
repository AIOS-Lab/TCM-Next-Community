"""Build the Windows x64 portable directory with PyInstaller."""
import argparse
import hashlib
import importlib.util
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def run(command, cwd=ROOT):
    subprocess.run(command, cwd=cwd, check=True)


def find_makensis():
    found = shutil.which('makensis') or shutil.which('makensis.exe')
    if found:
        return found
    for candidate in (
        Path(r'C:\Program Files (x86)\NSIS\makensis.exe'),
        Path(r'C:\Program Files\NSIS\makensis.exe'),
    ):
        if candidate.is_file():
            return str(candidate)
    return None


def sha256_file(path: Path) -> str:
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def build_zip(source_dir: Path, zip_path: Path):
    if zip_path.exists():
        zip_path.unlink()
    with zipfile.ZipFile(zip_path, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for file_path in sorted(source_dir.rglob('*')):
            if file_path.is_file():
                arcname = f'{source_dir.name}/{file_path.relative_to(source_dir).as_posix()}'
                zf.write(file_path, arcname)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--skip-frontend', action='store_true')
    parser.add_argument('--output-dir', type=Path, default=ROOT / 'dist')
    parser.add_argument('--version', default='0.1.0')
    parser.add_argument('--overwrite', action='store_true', help='Replace existing output directory/archives')
    parser.add_argument('--skip-zip', action='store_true', help='Skip creating the portable .zip archive')
    parser.add_argument('--skip-installer', action='store_true', help='Skip creating the NSIS setup .exe')
    args = parser.parse_args(argv)
    if not re.fullmatch(r'[0-9A-Za-z][0-9A-Za-z._-]*', args.version):
        parser.error('version must contain only letters, digits, dots, underscores and hyphens')
    run([sys.executable, str(ROOT / 'scripts/release_audit.py')])
    if sys.platform != 'win32' or platform.machine().lower() not in {'amd64', 'x86_64'}:
        parser.error('Windows x64 Python is required to build the win64 package')
    if importlib.util.find_spec('PyInstaller') is None:
        parser.error('PyInstaller is missing. Run: python -m pip install pyinstaller')
    if not args.skip_frontend:
        npm = shutil.which('npm.cmd') or shutil.which('npm')
        if not npm:
            parser.error('npm is missing. Install Node.js and frontend dependencies first')
        run([npm, 'run', 'build'], ROOT / 'frontend')
    if not (ROOT / 'frontend/dist/index.html').is_file():
        parser.error('frontend/dist/index.html is missing; build the frontend first')
    output = args.output_dir.resolve()
    output.mkdir(parents=True, exist_ok=True)
    package = output / f'TCM-Next-Community-v{args.version}-win64'
    if package.exists():
        if args.overwrite:
            shutil.rmtree(package)
        else:
            parser.error(f'output package already exists: {package}')
    with tempfile.TemporaryDirectory(prefix='tcm-portable-') as temp:
        work = Path(temp)
        icon_file = ROOT / 'scripts/tcm-next.ico'
        command = [sys.executable, '-m', 'PyInstaller', '--onedir', '--noconfirm', '--name', 'tcm-next-community',
                   '--paths', str(ROOT / 'backend'), '--distpath', str(work / 'dist'),
                   '--workpath', str(work / 'build'), '--specpath', str(work)]
        if icon_file.is_file():
            command.extend(['--icon', str(icon_file)])
        for name in ('uvicorn', 'fastapi', 'pydantic', 'sqlite3', 'httpx', 'anyio', 'starlette', 'app'):
            command.extend(['--hidden-import', name])
            if name != 'sqlite3':
                command.extend(['--collect-submodules', name])
        for path in sorted((ROOT / 'backend/app').rglob('*.py')):
            if '__pycache__' in path.parts or path.name.startswith('test_'):
                continue
            parts = path.relative_to(ROOT / 'backend').with_suffix('').parts
            if parts[-1] == '__init__':
                parts = parts[:-1]
            command.append('--hidden-import=' + '.'.join(parts))
        command.append(str(ROOT / 'backend/run_server.py'))
        run(command)
        staged = work / package.name
        shutil.copytree(work / 'dist/tcm-next-community', staged)
        for relative in ('frontend/dist', 'data/demo_kb', 'data/prompt_packs', 'config/ui', 'config/safety', 'config/clinical'):
            shutil.copytree(ROOT / relative, staged / relative, ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
        for relative in ('config/app_config.example.json', 'LICENSE', 'NOTICE.md'):
            destination = staged / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / relative, destination)
        if icon_file.is_file():
            shutil.copy2(icon_file, staged / 'tcm-next.ico')
        (staged / 'start_portable.bat').write_text('@echo off\ncd /d "%~dp0"\n"%~dp0tcm-next-community.exe" --host 127.0.0.1 --port 18000 %*\nif errorlevel 1 pause\n', encoding='utf-8')
        run([sys.executable, str(ROOT / 'scripts/release_audit.py'), '--target', str(staged)])
        sums = []
        for path in sorted(staged.rglob('*')):
            if path.is_file():
                sums.append(f'{sha256_file(path)}  {path.relative_to(staged).as_posix()}')
        (staged / 'SHA256SUMS.txt').write_text('\n'.join(sums) + '\n', encoding='utf-8')
        shutil.copytree(staged, package)

    release_sums = []
    if not args.skip_zip:
        zip_path = output / f'{package.name}.zip'
        build_zip(package, zip_path)
        release_sums.append(f'{sha256_file(zip_path)}  {zip_path.name}')
        print(f'Portable ZIP: {zip_path}')

    if not args.skip_installer:
        nsi = ROOT / 'scripts/installer.nsi'
        makensis = find_makensis()
        if not makensis:
            print('WARNING: makensis not found; skipping NSIS installer build.')
        elif not nsi.is_file():
            print(f'WARNING: {nsi} not found; skipping NSIS installer build.')
        else:
            setup_exe = output / f'{package.name}-setup.exe'
            if setup_exe.exists():
                setup_exe.unlink()
            nsi_cmd = [
                makensis,
                '/INPUTCHARSET', 'UTF8',
                f'/DAPP_VERSION={args.version}',
                f'/DSOURCE_DIR={package}',
                f'/DOUTPUT_FILE={setup_exe}',
                f'/DLICENSE_FILE={ROOT / "LICENSE"}',
            ]
            icon_file = ROOT / 'scripts/tcm-next.ico'
            if icon_file.is_file():
                nsi_cmd.append(f'/DICON_FILE={icon_file}')
            nsi_cmd.append(str(nsi))
            run(nsi_cmd)
            release_sums.append(f'{sha256_file(setup_exe)}  {setup_exe.name}')
            print(f'NSIS Installer: {setup_exe}')

    if release_sums:
        sums_file = output / 'SHA256SUMS.txt'
        sums_file.write_text('\n'.join(release_sums) + '\n', encoding='utf-8')
        print(f'Release SHA256SUMS: {sums_file}')

    print(f'Portable package: {package}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
