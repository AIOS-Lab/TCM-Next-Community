"""Single-file community database and composable atomic transactions."""
import os
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path


class SQLiteDatabase:
    def __init__(self, db_path=None):
        root = Path(__file__).resolve().parents[3]
        self.db_path = Path(db_path) if db_path is not None else Path(os.environ.get('TCM_COMMUNITY_DATA_DIR', root / 'data')) / 'local.db'
        self._state = threading.local()
        self._initialized = False
        self._lock = threading.RLock()

    def _connect(self):
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.db_path), timeout=5, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA journal_mode = WAL')
        conn.execute('PRAGMA foreign_keys = ON')
        conn.execute('PRAGMA busy_timeout = 5000')
        return conn

    def initialize(self):
        with self._lock:
            if self._initialized:
                return
            conn = self._connect()
            try:
                conn.executescript('''
                BEGIN IMMEDIATE;
                CREATE TABLE IF NOT EXISTS meta_info(key TEXT PRIMARY KEY, value TEXT NOT NULL);
                INSERT OR IGNORE INTO meta_info VALUES ('schema_version', '1');
                CREATE TABLE IF NOT EXISTS profiles(profile_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, metadata_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS fact_ledger(entry_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE, session_id TEXT NOT NULL, entry_type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS idx_fact_ledger_profile_created ON fact_ledger(profile_id, created_at);
                CREATE TABLE IF NOT EXISTS interaction_assets(asset_id TEXT PRIMARY KEY, profile_id TEXT NULL REFERENCES profiles(profile_id) ON DELETE CASCADE, session_id TEXT NOT NULL, asset_type TEXT NOT NULL, content_json TEXT NOT NULL, created_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS kv_documents(uri TEXT PRIMARY KEY, profile_id TEXT, is_dir INTEGER NOT NULL DEFAULT 0, content_text TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS idx_kv_documents_profile ON kv_documents(profile_id);
                COMMIT;
                ''')
                self._initialized = True
            finally:
                conn.close()

    @contextmanager
    def transaction(self):
        self.initialize()
        active = getattr(self._state, 'connection', None)
        if active is not None:
            depth = self._state.depth + 1
            self._state.depth = depth
            name = f'nested_{depth}'
            active.execute(f'SAVEPOINT {name}')
            try:
                yield active
                active.execute(f'RELEASE SAVEPOINT {name}')
            except BaseException:
                active.execute(f'ROLLBACK TO SAVEPOINT {name}')
                active.execute(f'RELEASE SAVEPOINT {name}')
                raise
            finally:
                self._state.depth -= 1
            return
        conn = self._connect()
        self._state.connection, self._state.depth = conn, 0
        try:
            conn.execute('BEGIN IMMEDIATE')
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            self._state.connection = None
            conn.close()


_default_db = None
_default_lock = threading.RLock()


def get_default_db():
    global _default_db
    with _default_lock:
        if _default_db is None:
            _default_db = SQLiteDatabase()
        return _default_db


def reset_default_db(db_path=None):
    global _default_db
    with _default_lock:
        _default_db = SQLiteDatabase(db_path)
        return _default_db
