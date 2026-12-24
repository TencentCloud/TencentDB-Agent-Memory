import io
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr

from remap_legacy_memory import LAYERS, main


class LegacyMappingTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.db = root / "vectors.db"
        self.backup = root / "before.db"
        self.target = ["--session-key", "hermes:a", "--team-id", "team-a",
                       "--agent-id", "agt-a", "--user-id", "alice"]
        self.apply = self.target + ["--apply", "--backup", str(self.backup)]
        self.conn = sqlite3.connect(self.db)
        self.addCleanup(self.conn.close)
        ddl = runpy.run_path(str(Path(__file__).with_name("v2-to-v3-migrate.py")))
        for table, fts in LAYERS:
            self.conn.execute(f"""CREATE TABLE {table} (
                record_id TEXT PRIMARY KEY, session_key TEXT, team_id TEXT, agent_id TEXT, user_id TEXT
            )""")
            self.conn.execute(ddl[fts.upper() + "_DDL"])
            column = "content" if fts == "l1_fts" else "message_text"
            for record, key, user in [("a", "hermes:a", "default"), ("b", "hermes:b", "default"),
                                      ("c", "hermes:a", "bob")]:
                values = (record, key, "default", "default", user)
                self.conn.execute(f"INSERT INTO {table} VALUES (?,?,?,?,?)", values)
                self.conn.execute(f"""INSERT INTO {fts}
                    (record_id,session_key,team_id,agent_id,user_id,{column})
                    VALUES (?,?,?,?,?,'ocean')""", values)
        self.conn.commit()

    def invoke(self, *args):
        output = io.StringIO()
        with redirect_stdout(output):
            main([str(self.db), *args])
        return json.loads(output.getvalue())

    def test_preview_and_inventory_do_not_write(self):
        self.assertEqual(self.invoke("--list"), [
            {"session_key": "hermes:a", "l0": 1, "l1": 1},
            {"session_key": "hermes:b", "l0": 1, "l1": 1},
        ])
        self.assertFalse(self.invoke(*self.target)["applied"])
        self.assertEqual(self.invoke("--list")[0]["l1"], 1)
        self.assertFalse(self.backup.exists())

    def test_only_selected_default_rows_and_fts_move_together(self):
        self.conn.execute("PRAGMA journal_mode=WAL")
        result = self.invoke(*self.apply)
        self.assertEqual(list(result["counts"].values()), [1] * 4)
        for table, fts in LAYERS:
            for name in (table, fts):
                rows = self.conn.execute(
                    f"SELECT record_id,team_id,agent_id,user_id FROM {name} ORDER BY record_id"
                ).fetchall()
                self.assertEqual(rows, [("a", "team-a", "agt-a", "alice"),
                                        ("b", "default", "default", "default"),
                                        ("c", "default", "default", "bob")])
            self.assertEqual(self.conn.execute(
                f"SELECT record_id FROM {fts} WHERE {fts} MATCH 'ocean' AND user_id='alice'"
            ).fetchall(), [("a",)])
        self.assertFalse(any(self.invoke(*self.target)["counts"].values()))
        self.db = self.backup
        self.assertEqual(self.invoke("--list")[0]["session_key"], "hermes:a")

    def test_preview_after_clean_wal_shutdown(self):
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.close()
        self.assertEqual(self.invoke(*self.target)["counts"]["l1_records"], 1)

    def test_missing_database_is_not_created(self):
        self.db = self.db.with_name("missing.db")
        with self.assertRaises(sqlite3.OperationalError):
            self.invoke("--list")
        self.assertFalse(self.db.exists())

    def test_missing_fts_is_supported(self):
        self.conn.execute("DROP TABLE l0_fts")
        self.assertEqual(self.invoke(*self.apply)["counts"]["l0_conversations"], 1)

    def test_mismatched_index_rolls_back_both_layers(self):
        self.conn.execute("UPDATE l1_fts SET user_id='other' WHERE record_id='a'")
        self.conn.commit()
        with self.assertRaisesRegex(ValueError, "l1_fts identity mismatch"):
            self.invoke(*self.apply)
        self.assertEqual(self.invoke("--list")[0]["l0"], 1)
        self.assertEqual(self.conn.execute("SELECT user_id FROM l0_fts WHERE record_id='a'").fetchone()[0], "default")

    def test_requires_new_backup_and_explicit_target(self):
        self.backup.write_text("existing")
        with self.assertRaises(FileExistsError):
            self.invoke(*self.apply)
        self.assertEqual(self.backup.read_text(), "existing")
        for args in [self.target[:-1] + ["default"], self.target + ["--apply"], ["--list", "--apply"]]:
            with self.assertRaises(SystemExit), redirect_stderr(io.StringIO()):
                self.invoke(*args)
        self.assertEqual(self.invoke("--list")[0]["l0"], 1)
