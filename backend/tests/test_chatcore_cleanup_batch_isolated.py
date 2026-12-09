"""tests.test_chatcore_cleanup_batch_isolated

测试 cleanup_batch_verified 在临时隔离夹具下的分批执行、每批核验与失败熔断机制 (FIX-06 第 5 条)：
- 验证分批执行（每批 <= 10）且每批核验通过后继续；
- 验证当某一批次删除失败或核验不通过时，立即停止后续批次，不盲目继续；
- 验证真实生产数据零接触。
"""

from pathlib import Path
import tempfile
import pytest

from scripts.cleanup_chatcore_test_data import cleanup_batch_verified


def test_cleanup_batch_verified_success_all_batches():
    with tempfile.TemporaryDirectory() as tmpdir:
        root = Path(tmpdir)
        # 创建 15 个待删目录
        items = []
        for i in range(1, 16):
            dir_name = f"target-{i}"
            (root / dir_name).mkdir()
            items.append({"dir_name": dir_name, "session_id": f"s-{i}"})

        # 每批 5 个，共 3 批
        cleaned_ids, failed = cleanup_batch_verified(items, root, id_key="session_id", batch_size=5)
        assert len(cleaned_ids) == 15
        assert len(failed) == 0
        # 验证所有目录物理消失
        assert len(list(root.iterdir())) == 0


def test_cleanup_batch_verified_stops_on_failure():
    with tempfile.TemporaryDirectory() as tmpdir:
        root = Path(tmpdir)
        # 创建 15 个目录
        items = []
        for i in range(1, 16):
            dir_name = f"target-{i}"
            (root / dir_name).mkdir()
            items.append({"dir_name": dir_name, "session_id": f"s-{i}"})

        # 模拟第 7 个目录发生删除异常（在批次 2 中，因为批次 1 是 1..5，批次 2 是 6..10）
        # 在 Windows 上给 target-7 锁定或只读，或者 monkeypatch rmtree
        import shutil
        original_rmtree = shutil.rmtree

        def broken_rmtree(path, *args, **kwargs):
            if "target-7" in str(path):
                raise PermissionError("Access denied simulating file lock")
            return original_rmtree(path, *args, **kwargs)

        shutil.rmtree = broken_rmtree
        try:
            cleaned_ids, failed = cleanup_batch_verified(items, root, id_key="session_id", batch_size=5)
            # 批次 1 (1..5) 成功删除
            assert len(cleaned_ids) == 5
            # 批次 2 失败
            assert len(failed) == 1
            assert failed[0]["id"] == "s-7"
            # 批次 3 (11..15) 必须停止，完全未被触碰！
            for i in range(11, 16):
                assert (root / f"target-{i}").exists()
        finally:
            shutil.rmtree = original_rmtree
