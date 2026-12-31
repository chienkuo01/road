"""Build an offline public doorplate index. Requires pyproj only for the import.

Usage: python tools/build_doorplates.py <Kaohsiung.csv> <Tainan.csv>
Source CSVs, TWD97 TM2 zone 121, Open Government Data License 1.0:
https://data.gov.tw/dataset/177859
https://data.tainan.gov.tw/Resource/af44f904-2f4c-49b2-aaf8-1a64dce09bd4
"""
import csv
import json
import sqlite3
import sys
import tempfile
from contextlib import closing
from pathlib import Path

from pyproj import Transformer

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from roadinsight.address_lookup import DOORS, HOUSE, clean, house_id
from roadinsight.geography import GEO


def load_csv(db,path):
    project = Transformer.from_crs(3826,4326,always_xy=True)
    districts = {}
    for city in ("高雄市","臺南市"):
        geo = json.loads((GEO/"districts"/(city+".geojson")).read_text(encoding="utf-8"))
        for feature in geo["features"]:
            prop=feature["properties"]
            code=prop["code"]
            districts[code[:2]+"0"+code[5:7]+"00"]=(city,prop["name"])
    with path.open(encoding="utf-8-sig", newline="") as stream:
        rows=csv.reader(stream)
        if next(rows)[4:9]!=["街路段","地區","巷","弄","號"]:
            raise ValueError("無法辨識門牌欄位")
        for row in rows:
            if len(row)!=11 or row[1] not in districts:
                continue
            city,district=districts[row[1]]
            street=clean((row[4] or row[5])+row[6]+row[7])
            match=HOUSE.match(clean(row[8]))
            if not street or not match:
                continue
            try:
                lon,lat=project.transform(float(row[9]),float(row[10]))
            except ValueError:
                continue
            if 22<lat<24 and 119<lon<122:
                yield city,street,district,house_id(match),round(lat,6),round(lon,6)


def ensure_doorplates():
    if DOORS.is_file() and DOORS.stat().st_size:
        return
    from official_data import fetch
    urls = {
        "Kaohsiung.csv": "https://data.kcg.gov.tw/File/directDownload/dd664f27-ddce-4721-88ef-3ece67308d77",
        "Tainan.csv": "https://data.tainan.gov.tw/File/DirectDownload/af44f904-2f4c-49b2-aaf8-1a64dce09bd4",
    }
    DOORS.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=DOORS.parent, prefix="incoming-") as folder:
        paths = []
        for name, url in urls.items():
            print("正在下載門牌資料", name, flush=True)
            path = Path(folder) / name
            path.write_bytes(fetch(url, 200*1024*1024))
            paths.append(path)
        build(paths, Path(folder) / DOORS.name)


def build(paths, tmp=None):
    tmp = tmp or DOORS.with_suffix(".building.db")
    if tmp.exists():
        raise FileExistsError(tmp)
    with closing(sqlite3.connect(tmp)) as db, db:
        db.execute("PRAGMA cache_size=-65536")
        db.execute("""CREATE TABLE doors(city TEXT,street TEXT,district TEXT,number TEXT,lat REAL,lon REAL,
          PRIMARY KEY(city,street,district,number)) WITHOUT ROWID""")
        for path in paths:
            db.executemany("INSERT OR IGNORE INTO doors VALUES(?,?,?,?,?,?)",load_csv(db,path))
            print(path.name,db.total_changes,flush=True)
        summary=db.execute("SELECT city,COUNT(*),COUNT(DISTINCT district) FROM doors GROUP BY city").fetchall()
        print(summary,flush=True)
        if len(summary)!=2 or any(n<100000 or d<35 for _,n,d in summary):
            raise ValueError("門牌資料未完整匯入")
        if db.execute("PRAGMA quick_check").fetchone()[0]!="ok":
            raise ValueError("門牌索引檢查失敗")
    tmp.replace(DOORS)


if __name__=="__main__":
    build([Path(file) for file in sys.argv[1:]])
