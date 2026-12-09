"""仅验证配置入口隔离；不导入全应用、不启动 HTTP、不访问在役 data。"""
import ast
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest


BACKEND = Path(__file__).resolve().parents[1]
SOURCE = BACKEND / "app" / "core" / "config_manager.py"


def config_payload():
    return {
        "app_name": "isolated-config", "version": "test",
        "server": {"host": "127.0.0.1", "port": 8765, "port_range": "8765-8766"},
        "openviking": {"host": "127.0.0.1", "port": 8767, "account": "test",
                       "user": "test", "shared_namespace": "shared", "user_namespace": "user"},
        "providers": {},
        "weights_and_measures": {"liang_to_gram": 1, "qian_to_gram": 1, "standard": "test"},
        "prompts": {"substrate_file": "test.md", "substrate_version": "test",
                    "role_prompt_version": "test", "task_prompt_version": "test",
                    "output_schema_version": "test", "fact_projection_version": "test",
                    "bundle_file": "test.json"},
    }


def prepare_root(tmp_path):
    root = tmp_path / "sandbox"
    (root / "config").mkdir(parents=True)
    (root / "config" / "app_config.json").write_text(json.dumps(config_payload()), encoding="utf-8")
    return root


def import_config(root, cwd):
    env = os.environ.copy()
    env.pop("TCM_RUNTIME_ROOT", None)
    env["TCM_PROJECT_ROOT"] = str(root)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONPATH"] = str(BACKEND)
    code = r'''
import json
import os
from pathlib import Path
import sys

allowed = Path(sys.argv[1]).resolve()
def audit(event, args):
    if event != "open" or not isinstance(args[0], (str, bytes, os.PathLike)):
        return
    path = Path(os.fsdecode(args[0])).resolve()
    if "data" in path.parts:
        raise RuntimeError("禁止访问 data: " + str(path))
    if path.suffix == ".json" and not path.is_relative_to(allowed):
        raise RuntimeError("禁止读取沙箱外配置: " + str(path))
sys.addaudithook(audit)
from app.core.config_manager import PROJECT_ROOT, CONFIG_FILE_DEFAULT, config_manager
print(json.dumps({"root": str(PROJECT_ROOT), "config": str(CONFIG_FILE_DEFAULT),
                  "app_name": config_manager.config.app_name,
                  "load_count": config_manager._load_count}))
'''
    return subprocess.run(
        [sys.executable, "-B", "-c", code, str(cwd)], cwd=cwd, env=env,
        capture_output=True, text=True, encoding="utf-8", timeout=30,
    )


def test_import_uses_prepared_absolute_project_root(tmp_path):
    root = prepare_root(tmp_path)
    result = import_config(root, tmp_path)
    assert result.returncode == 0, result.stderr
    result_data = json.loads(result.stdout)
    assert Path(result_data["root"]) == root.resolve()
    assert Path(result_data["config"]) == root / "config" / "app_config.json"
    assert result_data["app_name"] == "isolated-config"
    assert result_data["load_count"] == 1
    assert not (root / "data").exists()


def test_local_override_is_read_only_from_sandbox(tmp_path):
    root = prepare_root(tmp_path)
    (root / "config" / "app_config.local.json").write_text(
        json.dumps({"app_name": "sandbox-local"}), encoding="utf-8",
    )
    result = import_config(root, tmp_path)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["app_name"] == "sandbox-local"


@pytest.mark.parametrize("root_value", ["", "relative-root", "missing", "no-config", "file-root"])
def test_invalid_explicit_root_fails_without_source_fallback(tmp_path, root_value):
    if root_value == "missing":
        root_value = str(tmp_path / "missing")
    elif root_value == "no-config":
        empty = tmp_path / "no-config"
        empty.mkdir()
        root_value = str(empty)
    elif root_value == "file-root":
        file_root = tmp_path / "file-root"
        file_root.write_text("not a directory", encoding="utf-8")
        root_value = str(file_root)
    result = import_config(root_value, tmp_path)
    assert result.returncode != 0
    assert "TCM_PROJECT_ROOT" in result.stderr
    assert "禁止读取沙箱外配置" not in result.stderr


def test_invalid_sandbox_json_does_not_fallback(tmp_path):
    root = prepare_root(tmp_path)
    (root / "config" / "app_config.json").write_text("{", encoding="utf-8")
    result = import_config(root, tmp_path)
    assert result.returncode != 0
    assert "ConfigValidationError" in result.stderr
    assert "禁止读取沙箱外配置" not in result.stderr


@pytest.mark.parametrize("value", [0, -1, float("nan"), float("inf")])
def test_invalid_traditional_unit_rejected_in_sandbox(tmp_path, value):
    root = prepare_root(tmp_path)
    payload = config_payload()
    payload["traditional_units"] = {
        "default_action": "preserve_raw", "version": "v1", "rules": [{
            "unit": "枚", "grams_per_unit": value, "basis": "test", "source": "test",
            "rule_version": "v1", "applicability": {"herb": None, "form": None, "text_source": None},
            "enabled": True,
        }],
    }
    (root / "config" / "app_config.json").write_text(json.dumps(payload), encoding="utf-8")
    result = import_config(root, tmp_path)
    assert result.returncode != 0
    assert "ConfigValidationError" in result.stderr


def test_default_root_detection_is_unchanged_without_importing_live_config(monkeypatch, tmp_path):
    # 仅执行真实 find_project_root 函数，避免模块级单例读取在役配置。
    monkeypatch.delenv("TCM_PROJECT_ROOT", raising=False)
    tree = ast.parse(SOURCE.read_text(encoding="utf-8"))
    function = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "find_project_root")
    namespace = {"Path": Path, "os": os, "__file__": str(tmp_path / "app" / "core" / "config_manager.py")}
    (tmp_path / "config").mkdir()
    (tmp_path / "config" / "app_config.json").write_text("{}", encoding="utf-8")
    exec(compile(ast.Module(body=[function], type_ignores=[]), str(SOURCE), "exec"), namespace)
    assert namespace["find_project_root"]() == tmp_path
