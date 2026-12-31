"""Export a standalone teaching example from the current local accident database."""
import json
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from monitoring import build_replay, historical_example


def build(conn, city=""):
    example = historical_example(conn, city)
    if not example["ok"]:
        raise ValueError(example["error"])
    return build_replay(conn, example)


if __name__ == "__main__":
    db = ROOT / "data" / "roadinsight.db"
    with sqlite3.connect(db.as_uri()+"?mode=ro", uri=True) as connection:
        replay = build(connection)
    path = ROOT / "static" / "data" / "monitor-replay.json"
    path.write_text(json.dumps(replay, ensure_ascii=False, indent=2), encoding="utf-8")
    print(replay["day"], len(replay["events"]), replay["frames"][-1])
