"""tests.test_chatcore_summary_backfill_isolated

测试 chatcore_summary_backfill 脚本在临时隔离夹具下的行为 (FIX-01 第 6 条)：
- 验证 dry-run 模式只生成计划，不修改任何文件；
- 验证 apply 模式分批正确更新 message_count, turn_count, revision, 摘要；
- 验证真实生产数据零接触。
"""

import json
from pathlib import Path
import tempfile
import pytest

from scripts.chatcore_summary_backfill import plan_summary_backfill, execute_summary_backfill


@pytest.fixture
def temp_sessions_workspace():
    with tempfile.TemporaryDirectory() as tmpdir:
        root = Path(tmpdir)
        # 会话 1：历史零摘要（message_count=0），但物理有 3 条消息（2 operator, 1 assistant）
        s1 = root / "sess-001"
        s1.mkdir()
        (s1 / "session.json").write_text(
            json.dumps({"session_id": "sess-001", "title": "旧对话1", "message_count": 0, "turn_count": 0, "revision": 1}),
            encoding="utf-8",
        )
        (s1 / "messages").mkdir()
        (s1 / "messages" / "m1.json").write_text(
            json.dumps({"message_id": "m1", "role": "operator", "content": "首条提问", "sequence_no": 1, "created_at": 100}),
            encoding="utf-8",
        )
        (s1 / "messages" / "m2.json").write_text(
            json.dumps({"message_id": "m2", "role": "assistant", "content": "首条回答", "sequence_no": 2, "created_at": 105}),
            encoding="utf-8",
        )
        (s1 / "messages" / "m3.json").write_text(
            json.dumps({"message_id": "m3", "role": "operator", "content": "第二条提问", "sequence_no": 3, "created_at": 110}),
            encoding="utf-8",
        )

        # 会话 2：正常已有非零摘要，不应被列入候选
        s2 = root / "sess-002"
        s2.mkdir()
        (s2 / "session.json").write_text(
            json.dumps({"session_id": "sess-002", "title": "正常对话2", "message_count": 10, "turn_count": 5, "revision": 2}),
            encoding="utf-8",
        )

        # 会话 3：零摘要且物理无消息，不应被回填
        s3 = root / "sess-003"
        s3.mkdir()
        (s3 / "session.json").write_text(
            json.dumps({"session_id": "sess-003", "title": "真新对话3", "message_count": 0, "turn_count": 0, "revision": 1}),
            encoding="utf-8",
        )

        yield root


def test_plan_summary_backfill_identifies_candidates(temp_sessions_workspace):
    plan = plan_summary_backfill(temp_sessions_workspace)
    assert len(plan) == 1
    target = plan[0]
    assert target["session_id"] == "sess-001"
    assert target["old_message_count"] == 0
    assert target["new_message_count"] == 3
    assert target["new_turn_count"] == 2
    assert target["new_first_message_excerpt"] == "首条提问"
    assert target["new_last_focus_summary"] == "第二条提问"


def test_dry_run_leaves_files_unmodified(temp_sessions_workspace):
    s1_json_path = temp_sessions_workspace / "sess-001" / "session.json"
    mtime_before = s1_json_path.stat().st_mtime

    res = execute_summary_backfill(temp_sessions_workspace, dry_run=True)
    assert res["dry_run"] is True
    assert res["total_candidates"] == 1
    assert res["updated_count"] == 0

    # 文件保持未修改
    content = json.loads(s1_json_path.read_text(encoding="utf-8"))
    assert content["message_count"] == 0
    assert content["revision"] == 1


def test_apply_mode_updates_batches_and_revisions(temp_sessions_workspace):
    s1_json_path = temp_sessions_workspace / "sess-001" / "session.json"

    res = execute_summary_backfill(temp_sessions_workspace, dry_run=False, batch_size=5)
    assert res["dry_run"] is False
    assert res["updated_count"] == 1
    assert res["failed_count"] == 0

    content = json.loads(s1_json_path.read_text(encoding="utf-8"))
    assert content["message_count"] == 3
    assert content["turn_count"] == 2
    assert content["revision"] == 2
    assert content["first_message_excerpt"] == "首条提问"
    assert content["last_focus_summary"] == "第二条提问"
