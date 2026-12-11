"""Map a verified legacy SQLite session to an existing Panel identity (#1127)."""

import argparse
import json
import os
from pathlib import Path
import sqlite3
import sys
from contextlib import closing


LAYERS = (("l0_conversations", "l0_fts"), ("l1_records", "l1_fts"))
LEGACY = "team_id = 'default' AND agent_id = 'default' AND user_id = 'default'"
SELECTED = LEGACY + " AND session_key = ?"


def inventory(db):
    """Return counts without printing conversation text or memory content."""
    return [dict(row) for row in db.execute(f"""
        SELECT session_key, SUM(l0) AS l0, SUM(l1) AS l1 FROM (
            SELECT session_key, COUNT(*) AS l0, 0 AS l1 FROM l0_conversations
            WHERE {LEGACY} GROUP BY session_key
            UNION ALL
            SELECT session_key, 0 AS l0, COUNT(*) AS l1 FROM l1_records
            WHERE {LEGACY} GROUP BY session_key
        ) GROUP BY session_key ORDER BY session_key
    """)]


def backup_database(source_uri, path):
    # The write connection holds BEGIN IMMEDIATE. A separate reader can copy
    # the committed snapshot, including any committed WAL pages.
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    os.close(fd)
    try:
        with closing(sqlite3.connect(source_uri, uri=True)) as reader, \
                closing(sqlite3.connect(str(path))) as backup:
            reader.backup(backup)
            # Make a WAL snapshot usable as a standalone file without sidecars.
            backup.execute("PRAGMA journal_mode=DELETE")
    except Exception:
        path.unlink()
        raise


def remap(db, session_key, target, apply):
    counts = {}
    for table, fts in LAYERS:
        ids = f"SELECT record_id FROM {table} WHERE {SELECTED}"
        counts[table] = db.execute(
            f"SELECT COUNT(*) FROM {table} WHERE {SELECTED}", (session_key,)
        ).fetchone()[0]
        # FTS5 stores a copy of the identity, unlike vec0 which joins by ID.
        # Match the primary records before changing their scope.
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (fts,)).fetchone():
            where = f"record_id IN ({ids})"
            if db.execute(
                f"SELECT 1 FROM {fts} WHERE {where} AND ({LEGACY}) IS NOT TRUE LIMIT 1",
                (session_key,),
            ).fetchone():
                raise ValueError(f"{fts} identity mismatch. Check the index before remapping.")
            counts[fts] = db.execute(
                f"SELECT COUNT(*) FROM {fts} WHERE {where}", (session_key,)
            ).fetchone()[0]
            if apply:
                db.execute(
                    f"UPDATE {fts} SET team_id=?, agent_id=?, user_id=? WHERE {where}",
                    (*target, session_key),
                )
        if apply:
            db.execute(
                f"UPDATE {table} SET team_id=?, agent_id=?, user_id=? WHERE {SELECTED}",
                (*target, session_key),
            )
    return counts


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path, help="Existing v3 vectors.db (stop Gateway first)")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--list", action="store_true", help="List legacy session keys and counts")
    mode.add_argument("--session-key", help="Exact legacy session_key to move")
    parser.add_argument("--team-id")
    parser.add_argument("--agent-id")
    parser.add_argument("--user-id")
    parser.add_argument("--apply", action="store_true", help="Write changes (default: preview only)")
    parser.add_argument("--backup", type=Path, help="New backup file, required with --apply")
    args = parser.parse_args(argv)
    target = (args.team_id, args.agent_id, args.user_id)
    if args.list:
        if args.apply or args.backup or any(target):
            parser.error("--list takes no target or write options")
    else:
        if not args.session_key.strip() or any(
            not value or value != value.strip() or value == "default" for value in target
        ):
            parser.error("Provide an exact session key and non-default team, agent and user IDs")
        if args.apply != bool(args.backup):
            parser.error("Use --apply and --backup together")

    uri = args.database.resolve().as_uri()
    # A cleanly closed WAL database may need SQLite to recreate sidecars
    # even for a preview. Never create a missing source database.
    with closing(sqlite3.connect(uri + "?mode=rw", uri=True)) as db:
        if not args.apply:
            db.execute("PRAGMA query_only=ON")
        db.row_factory = sqlite3.Row
        if args.list:
            print(json.dumps(inventory(db), ensure_ascii=False, indent=2))
            return
        with db:
            db.execute("BEGIN IMMEDIATE" if args.apply else "BEGIN")
            if args.apply:
                backup_database(uri + "?mode=ro", args.backup)
            counts = remap(db, args.session_key, target, args.apply)
        print(json.dumps({"applied": args.apply, "counts": counts}))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, sqlite3.Error) as exc:
        sys.exit(f"Remap failed: {exc}")
