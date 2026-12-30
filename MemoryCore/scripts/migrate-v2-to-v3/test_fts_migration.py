"""Regression tests for SQLite FTS rebuilds during the offline upgrade."""

import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).with_name("v2-to-v3-migrate.py")


class FtsMigrationTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.db = sqlite3.connect(self.root / "vectors.db")
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE l0_conversations (
                record_id TEXT PRIMARY KEY, message_text TEXT, session_key TEXT,
                session_id TEXT, role TEXT, recorded_at TEXT, timestamp INTEGER
            );
            CREATE TABLE l1_records (
                record_id TEXT PRIMARY KEY, content TEXT, type TEXT, priority INTEGER,
                scene_name TEXT, session_key TEXT, session_id TEXT, timestamp_str TEXT,
                timestamp_start TEXT, timestamp_end TEXT, metadata_json TEXT, updated_time TEXT
            );
        """)

    def migrate(self):
        self.db.commit()
        subprocess.run(
            [sys.executable, "-X", "utf8", str(SCRIPT), str(self.root), "--db-only", "--no-backup"],
            check=True, stdout=subprocess.DEVNULL,
        )

    def test_chinese_keyword_survives_rebuild_and_rerun(self):
        # Legacy SQLite stores Jieba search tokens separately from the displayed text.
        self.db.executescript("""
            INSERT INTO l0_conversations(record_id, message_text, session_id)
                VALUES ('msg', '每次报销之前必须核对发票金额', 'chat');
            INSERT INTO l1_records(record_id, content) VALUES ('note', '财务团队每周汇总发票明细');
            CREATE VIRTUAL TABLE l0_fts USING fts5(
                message_text, message_text_original UNINDEXED, record_id UNINDEXED, session_id UNINDEXED
            );
            CREATE VIRTUAL TABLE l1_fts USING fts5(
                content, content_original UNINDEXED, record_id UNINDEXED
            );
            INSERT INTO l0_fts VALUES ('每次 报销 之前 必须 核对 发票 金额', '每次报销之前必须核对发票金额', 'msg', 'old');
            INSERT INTO l1_fts VALUES ('财务 团队 每周 汇总 发票 明细', '财务团队每周汇总发票明细', 'note');
        """)

        for run in (1, 2):
            self.migrate()
            with self.subTest(layer="L0", run=run):
                self.assertEqual(self.db.execute("""
                    SELECT record_id, message_text_original, session_id, user_id
                    FROM l0_fts WHERE l0_fts MATCH '发票'
                """).fetchall(), [("msg", "每次报销之前必须核对发票金额", "chat", "default")])
            with self.subTest(layer="L1", run=run):
                self.assertEqual(self.db.execute("""
                    SELECT record_id, content_original, team_id, version
                    FROM l1_fts WHERE l1_fts MATCH '发票'
                """).fetchall(), [("note", "财务团队每周汇总发票明细", "default", 0)])

    def test_only_reuse_tokens_for_matching_records(self):
        self.db.executescript("""
            ALTER TABLE l1_records ADD COLUMN user_id TEXT DEFAULT 'owner';
            INSERT INTO l1_records(record_id, content) VALUES
                ('keep', '每周预算汇总'), ('edited', 'new checklist'),
                ('empty', 'budget report'), ('missing', 'weekly status');
            CREATE VIRTUAL TABLE l1_fts USING fts5(
                content, content_original UNINDEXED, record_id UNINDEXED, user_id UNINDEXED
            );
            INSERT INTO l1_fts VALUES
                ('每周预算 汇总', '每周预算汇总', 'keep', 'old'),
                ('每周 预算 汇总', '每周预算汇总', 'keep', 'old'),
                ('每周预算汇总', '每周预算汇总', 'keep', 'old'),
                ('旧版 清单', '旧版清单', 'edited', 'old'),
                (' \t\n ', 'budget report', 'empty', 'old'),
                ('weekly   status', 'weekly status', 'deleted', 'old');
        """)
        self.migrate()
        self.assertEqual(self.db.execute(
            "SELECT record_id, content, user_id FROM l1_fts ORDER BY record_id"
        ).fetchall(), [
            ("edited", "new checklist", "owner"), ("empty", "budget report", "owner"),
            ("keep", "每周 预算 汇总", "owner"), ("missing", "weekly status", "owner"),
        ])

    def test_missing_index_and_legacy_index_without_original_text(self):
        self.db.executescript("""
            INSERT INTO l0_conversations(record_id, message_text) VALUES ('msg', 'deployment checklist');
            INSERT INTO l1_records(record_id, content) VALUES ('note', 'weekly checklist');
            CREATE VIRTUAL TABLE l1_fts USING fts5(content, record_id UNINDEXED);
            INSERT INTO l1_fts VALUES ('outdated', 'note');
        """)
        self.migrate()
        for table, record_id in (("l0_fts", "msg"), ("l1_fts", "note")):
            with self.subTest(table=table):
                self.assertEqual(self.db.execute(
                    f"SELECT record_id FROM {table} WHERE {table} MATCH 'checklist'"
                ).fetchall(), [(record_id,)])


if __name__ == "__main__":
    unittest.main()
