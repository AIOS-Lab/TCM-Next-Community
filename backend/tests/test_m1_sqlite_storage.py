"""M1 SQLite storage, single-DB deletion transaction, and FastAPI CRUD verification tests."""
import ast
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
import uuid
from unittest.mock import patch

from fastapi.testclient import TestClient

from app.domain.events import LedgerEvent
from app.storage import (
    SQLiteDatabase,
    SQLiteOperatorProfileStore,
    SQLiteFactLedgerStore,
    SQLiteInteractionAssetStore,
    LocalSQLiteClient,
    LocalURIBuilder,
    ResourceAlreadyExists,
    ResourceNotFound,
    StorageInvalidRequest,
    PersistenceFailureError,
    get_default_db,
    reset_default_db,
)
from app.storage.local_document_store import extract_profile_id
from app.core.profile_deletion_service import ProfileDeletionService
from app.core._profile_deletion.outcome import CONFIRM_SUFFIX


class StorageContractTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = SQLiteDatabase(Path(self.temp.name) / "nested" / "test.db")
        self.client = LocalSQLiteClient(self.db)
        self.profiles = SQLiteOperatorProfileStore(self.db)
        self.ledger = SQLiteFactLedgerStore(self.db)
        self.assets = SQLiteInteractionAssetStore(self.db)
        self.uri = LocalURIBuilder()

    def event(self, **changes):
        base = dict(
            event_id="event-1",
            event_type="PREFLIGHT_RESULT_LOGGED",
            workflow_id="wf-1",
            profile_id="p1",
            episode_id="ep1",
            command_id="cmd1",
            invocation_id="inv1",
        )
        base.update(changes)
        return LedgerEvent(**base)

    def profile(self):
        self.profiles.save_profile("p1", {"name": "Test", "gender": "unknown"})

    def test_schema_pragmas_and_transactions(self):
        with self.db.transaction() as conn:
            self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0], "wal")
            self.assertEqual(conn.execute("PRAGMA foreign_keys").fetchone()[0], 1)
            self.assertEqual(conn.execute("PRAGMA busy_timeout").fetchone()[0], 5000)
            self.assertEqual(
                conn.execute("SELECT value FROM meta_info WHERE key='schema_version'").fetchone()[0],
                "1",
            )
        with self.assertRaises(RuntimeError):
            with self.db.transaction():
                self.profile()
                self.assets.append_message("s1", {"message_id": "m1", "profile_id": "p1"})
                raise RuntimeError("rollback")
        self.assertIsNone(self.profiles.get_profile("p1"))
        self.assertEqual(self.assets.get_messages("s1"), [])
        with self.db.transaction():
            self.profile()
            with self.assertRaises(RuntimeError):
                with self.db.transaction() as conn:
                    conn.execute("UPDATE profiles SET display_name='bad'")
                    raise RuntimeError("savepoint rollback")
        with self.db.transaction() as conn:
            self.assertEqual(conn.execute("SELECT display_name FROM profiles").fetchone()[0], "Test")

    def test_documents_and_precise_prefixes(self):
        root = "local://user/documents"
        self.client.create_directory(root)
        self.assertEqual(self.client.list_children_strict(root), [])
        self.client.write_content(root + "/a", "hello")
        with self.assertRaises(ResourceAlreadyExists):
            self.client.write_content(root + "/a", "overwrite")
        with self.assertRaises(StorageInvalidRequest):
            self.client.delete_content(root)
        self.client.write_content(root + "/b/child", "hello world")
        self.client.write_content(root + "-other/file", "keep")
        self.assertEqual(len(self.client.list_children_strict(root)), 2)
        self.assertEqual(len(self.client.search("hello", target_uri=root)), 2)
        self.client.upsert_content(root + "/a", "changed")
        self.assertEqual(self.client.read_content(root + "/a"), "changed")
        self.assertTrue(self.client.delete_recursive(root))
        self.assertEqual(self.client.read_content(root + "-other/file"), "keep")
        with self.assertRaises(ResourceNotFound):
            self.client.stat_strict(root)
        self.assertFalse(self.client.delete_content(root + "/missing"))
        self.assertTrue(self.client.check_ready())

    def test_profile_episode_round_compatibility_and_restart(self):
        created = self.profiles.create_profile({"name": "A", "gender": "unknown"})
        pid = created["profile_id"]
        updated = self.profiles.patch_profile(pid, {"name": "B"}, expected_version=1)
        self.assertEqual(updated["version"], 2)
        with self.assertRaises(Exception):
            self.profiles.patch_profile(pid, {"name": "C"}, expected_version=1)
        self.assertEqual(self.profiles.count_active_profiles(), 1)
        self.assertEqual(self.profiles.set_archive_state(pid, "archived")["archive_state"], "archived")
        payload = {"chief_complaint": "test", "encounter_type": "first_visit"}
        episode = self.profiles.create_episode(pid, "ep1", payload, command_id="cmd1")
        self.assertEqual(self.profiles.create_episode(pid, "ep1", payload, command_id="cmd1"), episode)
        self.assertEqual(len(self.profiles.list_episodes(pid)), 1)
        kwargs = dict(
            command_id="round1",
            request_hash="hash1",
            workflow_id="wf1",
            session_id="s1",
            created_at=1,
            legacy_rounds=[],
        )
        row = self.profiles.allocate_round_index(pid, "ep1", **kwargs)
        self.assertEqual(self.profiles.allocate_round_index(pid, "ep1", **kwargs), row)
        fresh = SQLiteOperatorProfileStore(SQLiteDatabase(self.db.db_path))
        self.assertEqual(fresh.get_profile(pid)["name"], "B")
        self.assertEqual(fresh.read_round_index(pid, "ep1")["rounds"], [row])

    def test_ledger_idempotency_conflict_and_documents(self):
        self.profile()
        event = self.event()
        self.assertEqual(self.ledger.append_event(event), "created")
        self.assertEqual(
            self.ledger.append_event(event.model_copy(update={"timestamp": event.timestamp + 1})),
            "idempotent_replay",
        )
        with self.assertRaises(PersistenceFailureError):
            self.ledger.append_event(event.model_copy(update={"payload": {"changed": True}}))
        self.assertEqual(self.ledger.get_events("p1", "ep1"), [event])
        self.profiles.verify_episode_events("p1", "ep1")
        with self.assertRaises(PersistenceFailureError):
            self.ledger.append_event(event.model_copy(update={"event_id": "orphan", "profile_id": "missing"}))
        snapshot = {"profile_id": "p1", "episode_id": "ep1", "value": 1}
        self.ledger.save_projection("p1", "ep1", snapshot)
        self.assertEqual(self.ledger.get_snapshot("p1", "ep1"), snapshot)
        for method, uri in (
            (self.ledger.create_reasoning_record, self.uri.reasoning),
            (self.ledger.create_review_record, self.uri.review),
            (self.ledger.create_confirmation_record, self.uri.confirmation),
        ):
            self.assertEqual(method("p1", "ep1", "r1", snapshot), "created")
            self.assertEqual(method("p1", "ep1", "r1", snapshot), "idempotent_replay")
            self.assertEqual(self.ledger.get_record(uri("p1", "ep1", "r1")), snapshot)
        self.ledger.save_pending_draft("p1", "ep1", snapshot)
        self.assertEqual(self.ledger.get_pending_draft("p1", "ep1"), snapshot)
        self.assertTrue(self.ledger.delete_pending_draft("p1", "ep1"))
        self.assertIsNone(self.ledger.get_pending_draft("p1", "ep1"))

    def test_assets_foreign_keys_and_cascade(self):
        self.profile()
        self.ledger.append_event(self.event())
        message = {"message_id": "m1", "profile_id": "p1", "created_at": 1}
        self.assertEqual(self.assets.append_message("s1", message), "created")
        self.assertEqual(self.assets.append_message("s1", message), "idempotent_replay")
        with self.assertRaises(ValueError):
            self.assets.append_message("s1", {**message, "created_at": 2})
        with self.assertRaises(sqlite3.IntegrityError):
            self.assets.append_message("s2", {"message_id": "bad", "profile_id": "missing"})
        self.assets.append_message("standalone", {"message_id": "m1"})
        self.assets.save_rule_asset("d1", "1.0", {"rule": 1})
        self.assets.save_rule_asset("d1", "2.0", {"rule": 2})
        self.assertEqual(self.assets.list_rule_asset_versions("d1"), ["1.0", "2.0"])
        self.assertEqual(self.assets.get_rule_asset("d1", "1.0"), {"rule": 1})
        self.client.delete_recursive(self.uri.profile_dir("p1"))
        self.assertEqual(self.ledger.get_events("p1", "ep1"), [])
        self.assertEqual(self.assets.get_messages("s1"), [])
        self.assertEqual(len(self.assets.get_messages("standalone")), 1)
        self.assertEqual(self.assets.get_rule_asset("d1", "1.0"), {"rule": 1})
        with self.db.transaction() as conn:
            self.assertEqual(
                conn.execute("SELECT count(*) FROM kv_documents WHERE profile_id='p1'").fetchone()[0],
                0,
            )

    def test_profile_deletion_service_preview_and_atomic_cascade(self):
        created = self.profiles.create_profile({"name": "张三", "gender": "unknown"})
        pid = created["profile_id"]
        self.ledger.append_event(self.event(profile_id=pid))
        self.assets.append_message("sess-del", {"message_id": "msg-del", "profile_id": pid})
        self.ledger.save_projection(pid, "ep1", {"profile_id": pid, "summary": "ok"})

        svc = ProfileDeletionService(client=self.client, uri=self.uri, db=self.db)
        with patch("app.core.profile_deletion_service.get_current_principal_id", return_value="operator-test"):
            preview = svc.preview(pid, created["version"])
            self.assertEqual(preview.result, "preview")
            self.assertEqual(preview.body["counts"]["fact_ledger"], 1)
            self.assertEqual(preview.body["counts"]["interaction_assets"], 1)
            self.assertGreaterEqual(preview.body["counts"]["kv_documents"], 1)

            delete_payload = {
                "profile_id": pid,
                "command_id": "del-cmd-1",
                "expected_version": created["version"],
                "preview_id": preview.body["preview_id"],
                "inventory_digest": preview.body["inventory_digest"],
                "confirmation": "张三" + CONFIRM_SUFFIX,
            }
            deleted = svc.delete_profile(delete_payload)
            self.assertEqual(deleted.result, "deleted")
            self.assertEqual(deleted.body["state"], "deleted")

            # Idempotent replay with same command_id
            replay = svc.delete_profile(delete_payload)
            self.assertEqual(replay.result, "idempotent_replay")

            # Deleting already-deleted profile with new preview fails cleanly
            missing_preview = svc.preview(pid, created["version"])
            self.assertNotEqual(missing_preview.result, "preview")

        self.assertIsNone(self.profiles.get_profile(pid))
        self.assertEqual(self.ledger.get_events(pid, "ep1"), [])
        self.assertEqual(self.assets.get_messages("sess-del"), [])
        with self.db.transaction() as conn:
            self.assertEqual(
                conn.execute("SELECT count(*) FROM kv_documents WHERE profile_id=?", (pid,)).fetchone()[0],
                0,
            )

    def test_uri_coverage_and_singleton_reset(self):
        app_dir = Path(__file__).resolve().parents[1] / "app"
        methods = set()
        for path in app_dir.rglob("*.py"):
            tree = ast.parse(path.read_text(encoding="utf-8-sig"))
            aliases = {
                alias.asname or alias.name
                for item in ast.walk(tree)
                if isinstance(item, ast.ImportFrom)
                for alias in item.names
                if alias.name.endswith("_uri")
            }
            for node in ast.walk(tree):
                if (
                    isinstance(node, ast.Call)
                    and isinstance(node.func, ast.Attribute)
                    and (ast.unparse(node.func.value) == "self.uri" or ast.unparse(node.func.value) in aliases)
                ):
                    methods.add(node.func.attr)
        self.assertEqual(sorted(name for name in methods if not hasattr(self.uri, name)), [])
        with patch.dict(os.environ, {"TCM_COMMUNITY_DATA_DIR": self.temp.name}):
            self.assertEqual(SQLiteDatabase().db_path, Path(self.temp.name) / "local.db")
        with patch("app.storage.sqlite_db._default_db", self.db):
            self.assertIs(get_default_db(), self.db)
            replacement = reset_default_db(Path(self.temp.name) / "reset.db")
            self.assertIs(get_default_db(), replacement)


class M1FastAPIEndpointsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self._prev_db = get_default_db()
        reset_default_db(Path(self.temp.name) / "api_test.db")
        self.addCleanup(lambda: reset_default_db(self._prev_db.db_path))

        from app.main import app

        self.http = TestClient(app)

    def test_health_and_profile_crud_without_openviking(self):
        r_health = self.http.get("/health")
        self.assertEqual(r_health.status_code, 200)
        body = r_health.json()
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["storage"], "sqlite")
        self.assertEqual(body["schema_version"], "1")

        r_sys = self.http.get("/api/v1/system/health")
        self.assertEqual(r_sys.status_code, 200)

        r_list_empty = self.http.get("/api/v1/profiles")
        self.assertEqual(r_list_empty.status_code, 200)

        # Create profile
        r_create = self.http.post(
            "/api/v1/profiles",
            json={
                "command_id": str(uuid.uuid4()),
                "expected_version": 0,
                "profile": {"name": "李四", "gender": "male"},
            },
        )
        self.assertIn(r_create.status_code, (200, 201), r_create.text)
        created = r_create.json()
        pid = created.get("profile_id") or created.get("profile", {}).get("profile_id")
        self.assertTrue(pid)

        # Patch profile
        r_patch = self.http.patch(
            f"/api/v1/profiles/{pid}",
            json={
                "command_id": str(uuid.uuid4()),
                "expected_version": 1,
                "profile": {"name": "李四改"},
            },
        )
        self.assertEqual(r_patch.status_code, 200, r_patch.text)

        # List profiles reflects created item
        r_list = self.http.get("/api/v1/profiles")
        self.assertEqual(r_list.status_code, 200)
        items = r_list.json()
        if isinstance(items, dict):
            items = items.get("profiles") or items.get("items") or []
        self.assertTrue(any(p.get("profile_id") == pid for p in items))


if __name__ == "__main__":
    unittest.main()
