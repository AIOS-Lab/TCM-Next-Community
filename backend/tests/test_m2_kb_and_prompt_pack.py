"""M2 verification: LocalKnowledgeEngine (demo_kb + FTS5 + custom_kb) & PromptPackLoader."""
import json
from pathlib import Path
import tempfile
import unittest

from app.storage.knowledge_engine import LocalKnowledgeEngine
from app.core.prompt_bundle import PromptPackLoader, PromptBundleError, load_bundle

REPO_ROOT = Path(__file__).resolve().parents[2]
DEMO_KB_DIR = REPO_ROOT / "data" / "demo_kb"
PROMPT_PACKS_DIR = REPO_ROOT / "data" / "prompt_packs"


class M2KnowledgeEngineTests(unittest.TestCase):
    def test_demo_kb_jsonl_schema_and_count(self):
        jsonl_path = DEMO_KB_DIR / "classics_shanghan_jingui.jsonl"
        self.assertTrue(jsonl_path.is_file(), f"missing {jsonl_path}")
        rows = [
            json.loads(line)
            for line in jsonl_path.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        self.assertGreaterEqual(len(rows), 20)
        self.assertLessEqual(len(rows), 30)
        required = {"id", "source", "chapter", "original_text", "keywords", "formula_name"}
        for row in rows:
            self.assertTrue(required.issubset(row.keys()), f"missing keys in {row}")
            self.assertTrue(str(row["original_text"]).strip())

    def test_search_classics_and_contraindications(self):
        engine = LocalKnowledgeEngine(demo_kb_dir=DEMO_KB_DIR)

        r1 = engine.search_classics("太阳中风 桂枝汤", limit=5)
        self.assertEqual(r1.status, "ok")
        self.assertTrue(any(item.get("formula_name") == "桂枝汤" for item in r1.items))

        r2 = engine.search_classics("往来寒热 小柴胡汤", limit=5)
        self.assertEqual(r2.status, "ok")
        self.assertTrue(any(item.get("formula_name") == "小柴胡汤" for item in r2.items))

        r_miss = engine.search_classics("量子纠缠超导芯片完全无关词", limit=5)
        self.assertEqual(r_miss.status, "no_match")
        self.assertEqual(r_miss.items, [])

        alerts_18 = engine.check_contraindications(["附子", "半夏", "生姜"])
        self.assertGreaterEqual(len(alerts_18), 1)
        self.assertTrue(any(a.get("rule_type") == "十八反" for a in alerts_18))

        alerts_19 = engine.check_contraindications(["人参", "五灵脂"])
        self.assertGreaterEqual(len(alerts_19), 1)
        self.assertTrue(any(a.get("rule_type") == "十九畏" for a in alerts_19))

        self.assertEqual(engine.check_contraindications(["桂枝", "白芍", "炙甘草", "生姜", "大枣"]), [])

    def test_custom_kb_extension_and_evidence_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            custom_dir = Path(tmp) / "custom_kb"
            custom_dir.mkdir(parents=True, exist_ok=True)
            custom_entry = {
                "id": "custom-001",
                "source": "自定义笔记",
                "chapter": "测试篇",
                "formula_name": "玉屏风散",
                "original_text": "益气固表止汗，黄芪白术防风组成。",
                "keywords": ["玉屏风散", "自汗", "益气固表"],
            }
            (custom_dir / "my_notes.jsonl").write_text(
                json.dumps(custom_entry, ensure_ascii=False) + "\n",
                encoding="utf-8",
            )
            engine = LocalKnowledgeEngine(demo_kb_dir=DEMO_KB_DIR, custom_kb_dir=custom_dir)
            res = engine.search_classics("玉屏风散 益气固表", limit=5)
            self.assertEqual(res.status, "ok")
            self.assertTrue(any(item.get("formula_name") == "玉屏风散" for item in res.items))

            # search_evidence gracefully succeeds or returns structured bundle without raising
            ev = engine.search_evidence("桂枝汤 太阳中风", limit=3)
            self.assertIsNotNone(ev)


class M2PromptPackLoaderTests(unittest.TestCase):
    def test_load_community_standard_pack(self):
        loader = PromptPackLoader(packs_dir=PROMPT_PACKS_DIR, active_pack="community-standard")
        snap = loader.load()
        self.assertEqual(snap.id, "community-standard")
        self.assertEqual(snap.version, "0.1.0")
        self.assertGreater(len(snap.templates), 0)
        self.assertGreater(len(snap.routes), 0)
        self.assertEqual(snap.review_policy.get("max_corrections"), 1)

        # Default load_bundle() resolves community-standard cleanly
        default_snap = load_bundle()
        self.assertEqual(default_snap.id, "community-standard")

    def test_invalid_pack_errors_clearly(self):
        with tempfile.TemporaryDirectory() as tmp:
            packs = Path(tmp)

            # 1. Missing pack / manifest
            with self.assertRaises(PromptBundleError):
                PromptPackLoader(packs_dir=packs, active_pack="non-existent").load()

            # 2. Path traversal blocked
            bad_pack = packs / "bad-traversal"
            bad_pack.mkdir(parents=True)
            (bad_pack / "manifest.json").write_text(
                json.dumps(
                    {
                        "pack_id": "bad-traversal",
                        "version": "0.1.0",
                        "schema_version": "1",
                        "routes": {
                            "intake": {"role": "../escape.md", "action": "a.md"},
                            "reasoning": {"role": "r.md", "action": "a.md"},
                            "review": {"role": "v.md", "action": "a.md"},
                        },
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaises(PromptBundleError):
                PromptPackLoader(packs_dir=packs, active_pack="bad-traversal").load()

            # 3. Executable script extension blocked
            script_pack = packs / "bad-script"
            script_pack.mkdir(parents=True)
            (script_pack / "evil.py").write_text("print('no')", encoding="utf-8")
            (script_pack / "manifest.json").write_text(
                json.dumps(
                    {
                        "pack_id": "bad-script",
                        "version": "0.1.0",
                        "schema_version": "1",
                        "routes": {
                            "intake": {"role": "evil.py", "action": "evil.py"},
                            "reasoning": {"role": "evil.py", "action": "evil.py"},
                            "review": {"role": "evil.py", "action": "evil.py"},
                        },
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaises(PromptBundleError):
                PromptPackLoader(packs_dir=packs, active_pack="bad-script").load()


if __name__ == "__main__":
    unittest.main()
