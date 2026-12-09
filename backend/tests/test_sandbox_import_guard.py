"""验证审计边界；所有破坏性探针都必须在真正修改前被拒绝。"""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "verify_sandbox_import.py"


class SandboxGuardTests(unittest.TestCase):
    def probe(self, operation):
        sandbox = Path(tempfile.mkdtemp(prefix="tcm-guard-test-"))
        code = '''
import importlib.util, json, os, pathlib, socket, sys
spec = importlib.util.spec_from_file_location("guard", sys.argv[1])
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)
root = pathlib.Path(sys.argv[2]).resolve()
writes, network, blocked = [], [], []
guard.install_guard(root, writes, network, blocked)
try:
    exec(sys.argv[3])
    result = "allowed"
except guard.GuardViolation:
    result = "blocked"
print(json.dumps({"result":result,"writes":writes,"network":network,"blocked":blocked}))
'''
        result = subprocess.run([sys.executable, "-B", "-c", code, str(SCRIPT), str(sandbox), operation], capture_output=True, text=True, encoding="utf-8", timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_inside_write_is_recorded(self):
        report = self.probe('(root / "inside.txt").write_text("synthetic")')
        self.assertEqual(report["result"], "allowed")
        self.assertTrue(report["writes"][0]["allowed"])

    def test_outside_write_is_blocked(self):
        report = self.probe('(root.parent / "must-not-create-guard.txt").write_text("forbidden")')
        self.assertEqual(report["result"], "blocked")
        self.assertFalse(report["writes"][0]["allowed"])

    def test_outside_mkdir_is_blocked(self):
        self.assertEqual(self.probe('(root.parent / "must-not-mkdir-guard").mkdir()')["result"], "blocked")

    def test_outside_delete_is_blocked(self):
        self.assertEqual(self.probe('(root.parent / "must-not-delete-guard.txt").unlink()')["result"], "blocked")

    def test_rename_escape_is_blocked(self):
        self.assertEqual(self.probe('os.rename(root / "missing", root.parent / "must-not-rename-guard")')["result"], "blocked")

    def test_socket_connect_is_blocked_before_network(self):
        report = self.probe('socket.socket().connect(("127.0.0.1", 1))')
        self.assertEqual(report["result"], "blocked")
        self.assertEqual(report["network"], [{"event": "socket.connect"}])

    def test_async_runner_uses_no_sockets(self):
        report = self.probe('exec("async def verify():\\n    return 42"); assert guard.run_without_sockets(verify()) == 42')
        self.assertEqual(report["result"], "allowed")
        self.assertEqual(report["network"], [])

    def test_async_runner_preserves_callbacks_and_tasks(self):
        report = self.probe('exec("import asyncio\\nasync def verify():\\n    seen = []\\n    loop = asyncio.get_running_loop()\\n    loop.call_soon(seen.append, 1)\\n    loop.call_later(0, seen.append, 2)\\n    async def worker():\\n        await asyncio.sleep(0)\\n        seen.append(3)\\n    await asyncio.create_task(worker())\\n    await asyncio.sleep(0)\\n    assert sorted(seen) == [1, 2, 3]\\n"); guard.run_without_sockets(verify())')
        self.assertEqual(report["result"], "allowed")
        self.assertEqual(report["network"], [])

    def test_async_runner_still_blocks_network(self):
        report = self.probe('exec("async def verify():\\n    socket.socket().bind((\\\"127.0.0.1\\\", 0))"); guard.run_without_sockets(verify())')
        self.assertEqual(report["result"], "blocked")
        self.assertEqual(report["network"], [{"event": "socket.bind"}])

    def test_local_credentials_are_never_read(self):
        self.assertEqual(self.probe('(root / "app_config.local.json").read_text()')["result"], "blocked")

    def test_live_data_is_never_read(self):
        self.assertEqual(self.probe('(root.parent / "data" / "not-read.txt").read_text()')["result"], "blocked")

    def test_actual_lifespan_twice_does_not_seed_or_write(self):
        """隔离行为测试：进入真实应用生命周期两次，不连接外部服务。"""
        spec = importlib.util.spec_from_file_location("sandbox_guard_lifespan", SCRIPT)
        guard = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(guard)
        temporary = tempfile.TemporaryDirectory(prefix="tcm-lifespan-test-")
        self.addCleanup(temporary.cleanup)
        with patch.object(guard.tempfile, "mkdtemp", return_value=temporary.name):
            root = guard.prepare_sandbox()
        backend = Path(__file__).resolve().parents[1]
        env = {key: value for key, value in os.environ.items() if key.upper() in {"SYSTEMROOT", "WINDIR", "PATH"}}
        env.update(TCM_PROJECT_ROOT=str(root), PYTHONPATH=str(backend), PYTHONDONTWRITEBYTECODE="1",
                   PYTHONIOENCODING="utf-8", TEMP=str(root), TMP=str(root), HOME=str(root), USERPROFILE=str(root),
                   PROCESSED_COMMANDS_FILE=str(root / "data" / "processed_commands.json"),
                   AGENT_CALLS_FILE=str(root / "data" / "agent_calls.jsonl"),
                   TCM_WRITE_LOCK_PATH=str(root / "write.lock"))
        code = '''
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location("guard", sys.argv[1])
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)
root = pathlib.Path(sys.argv[2]).resolve()
writes, network, blocked = [], [], []
guard.install_guard(root, writes, network, blocked)
import app.main
from app.storage import operator_profile_store
calls = []
def forbidden_seed():
    calls.append(True)
    raise AssertionError("启动不应调用 ensure_seeds")
operator_profile_store.ensure_seeds = forbidden_seed
before_writes = len(writes)
async def check():
    for _ in range(2):
        async with app.main.app.router.lifespan_context(app.main.app):
            pass
guard.run_without_sockets(check())
assert not calls, calls
assert len(writes) == before_writes, writes[before_writes:]
assert not network, network
assert not blocked, blocked
'''
        result = subprocess.run([sys.executable, "-B", "-c", code, str(SCRIPT), str(root)], cwd=root,
                                env=env, capture_output=True, text=True, encoding="utf-8", timeout=90)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_sandbox_template_has_only_synthetic_providers(self):
        spec = importlib.util.spec_from_file_location("sandbox_guard_preparation", SCRIPT)
        guard = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(guard)
        root = guard.prepare_sandbox()
        payload = json.loads((root / "config" / "app_config.json").read_text(encoding="utf-8"))
        self.assertEqual(payload["agents"]["mode"], "stub")
        self.assertEqual(payload["openviking"]["host"], "127.0.0.1")
        self.assertEqual(payload["openviking"]["port"], 1)
        self.assertTrue(all(p["api_key"] == "synthetic-not-a-secret" for p in payload["providers"].values()))
        self.assertFalse((root / "config" / "app_config.local.json").exists())
        self.assertFalse((root / "data").exists())


if __name__ == "__main__":
    unittest.main()
