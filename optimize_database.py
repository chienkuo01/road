"""Build read-optimized indexes and exact aggregate cache for RoadInsight.
Safe to rerun after importing; the accident records themselves are unchanged.
"""
import argparse
import sqlite3
from pathlib import Path

ROOT=Path(__file__).resolve().parent

def optimize(conn):
    with conn:
        conn.execute("CREATE INDEX IF NOT EXISTS idx_ri_region_coord ON accidents(REPLACE(TRIM(city),'台','臺'), REPLACE(TRIM(district),'台','臺'), CAST(latitude AS REAL), CAST(longitude AS REAL))")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_ri_region_category_coord ON accidents(REPLACE(TRIM(city),'台','臺'), REPLACE(TRIM(district),'台','臺'), category, CAST(latitude AS REAL), CAST(longitude AS REAL))")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_ri_coord ON accidents(CAST(latitude AS REAL), CAST(longitude AS REAL))")
        conn.execute("CREATE TABLE IF NOT EXISTS roadinsight_stats (category TEXT, city TEXT, district TEXT, total INTEGER, injuries INTEGER, invalid_injuries INTEGER, first_date TEXT, last_date TEXT)")
        conn.execute("DELETE FROM roadinsight_stats")
        conn.execute("""INSERT INTO roadinsight_stats
            SELECT category, REPLACE(TRIM(city),'台','臺'), REPLACE(TRIM(district),'台','臺'), COUNT(*),
            COALESCE(SUM(CAST(injured AS INTEGER)),0),
            SUM(CASE WHEN injured IS NULL OR TRIM(CAST(injured AS TEXT)) = '' OR TRIM(CAST(injured AS TEXT)) GLOB '*[^0-9]*' THEN 1 ELSE 0 END),
            MIN(NULLIF(date,'')), MAX(NULLIF(date,''))
            FROM accidents GROUP BY 1,2,3""")
        # Never serve stale aggregates if another program writes the accident table.
        for action in ("INSERT","UPDATE","DELETE"):
            conn.execute(f"CREATE TRIGGER IF NOT EXISTS ri_invalidate_{action.lower()} AFTER {action} ON accidents BEGIN DELETE FROM roadinsight_stats; END")
        conn.execute("ANALYZE")
    return conn.execute("SELECT COUNT(*) FROM roadinsight_stats").fetchone()[0]

if __name__=="__main__":
    p=argparse.ArgumentParser();p.add_argument("--db",type=Path,default=ROOT/"data/roadinsight.db")
    args=p.parse_args()
    if not args.db.exists():raise FileNotFoundError(args.db)
    with sqlite3.connect(args.db) as c:
        print("行政區統計快取:",optimize(c),"組")
        print("Database integrity:",c.execute("PRAGMA quick_check").fetchone()[0])
