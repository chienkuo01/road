"""Import official A1/A2 JSON files and ZIP archives into an accident-level SQLite DB.

Usage: py build_database.py
       py build_database.py --source data/raw --output data/roadinsight.db
This script will not replace an existing database unless --replace is specified.
"""
import argparse
import collections
import datetime as dt
import hashlib
import json
import math
import re
import sqlite3
import zipfile
from pathlib import Path

from roadinsight import DATA
CITIES = ("臺北市","新北市","基隆市","桃園市","新竹市","新竹縣","苗栗縣","臺中市","彰化縣","南投縣","雲林縣","嘉義市","嘉義縣","臺南市","高雄市","屏東縣","宜蘭縣","花蓮縣","臺東縣","澎湖縣","金門縣","連江縣")
CITY_RX = re.compile("|".join(CITIES))
CITY_DISTRICTS = {"臺北市","新北市","基隆市","桃園市","新竹市","臺中市","嘉義市","臺南市","高雄市"}
REQUIRED = {"發生日期","發生時間","事故類別名稱","發生地點","經度","緯度","當事者順位","死亡受傷人數"}
FIELDS = ("accident_id","category","date","time","city","district","location","longitude","latitude","deaths","injured","weather","light","road_type","road_shape","speed_limit","accident_type","accident_subtype","cause","cause_group","police_unit","source_file")
DETAIL_FIELDS = {
    "vehicle":"當事者區分-類別-大類別名稱-車種",
    "vehicle_subtype":"當事者區分-類別-子類別名稱-車種",
    "movement":"當事者行動狀態子類別名稱",
    "road_detail":"道路型態子類別名稱",
    "position":"事故位置子類別名稱",
    "surface":"路面狀況-路面狀態名稱",
    "signal":"號誌-號誌種類名稱",
    "visibility":"道路障礙-視距名稱",
}
FIELDS += tuple(DETAIL_FIELDS)
CREATE = """CREATE TABLE accidents (
    accident_id TEXT PRIMARY KEY, category TEXT NOT NULL, date TEXT NOT NULL, time TEXT,
    city TEXT, district TEXT, location TEXT, longitude REAL, latitude REAL,
    deaths INTEGER, injured INTEGER, weather TEXT, light TEXT, road_type TEXT,
    road_shape TEXT, speed_limit INTEGER, accident_type TEXT, accident_subtype TEXT,
    cause TEXT, cause_group TEXT, police_unit TEXT, source_file TEXT NOT NULL,
""" + ", ".join(f"{name} TEXT" for name in DETAIL_FIELDS) + ")"
def clean(v):
    return str(v if v is not None else "").strip()
def norm(v):
    return clean(v).replace("台","臺")
def date_value(s):
    return dt.datetime.strptime(clean(s),"%Y%m%d").date().isoformat()
def time_value(s):
    try: return dt.datetime.strptime(clean(s).zfill(6),"%H%M%S").time().isoformat()
    except ValueError: return None
def numeric(s):
    try:
        f=float(s)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError): return None
def injury(s):
    m=re.fullmatch(r"死亡\s*(\d+)\s*[;；]\s*受傷\s*(\d+)",clean(s))
    return (int(m[1]),int(m[2])) if m else (None,None)
def identify(row):
    a=norm(row.get("發生地點"))
    # Address takes priority; police unit is only a fallback for incomplete addresses.
    m=CITY_RX.match(a)
    if m:
        city=m.group(); rest=a[len(city):]
    else:
        m=CITY_RX.search(norm(row.get("處理單位名稱警局層")))
        city=m.group() if m else None; rest=a
    if not city: return None,None
    if city in CITY_DISTRICTS:
        d=re.match(r"^([^\d /，,。]{1,5}?區)",rest)
    else:
        d=re.match(r"^([^\d /，,。]{1,5}?[鄉鎮市])",rest)
    return city,d.group(1) if d else None

def read_source(path):
    if path.suffix.lower()==".zip":
        with zipfile.ZipFile(path) as z:
            files=[i for i in z.infolist() if i.filename.lower().endswith(".json") and not i.is_dir()]
            if len(files)!=1: raise ValueError(f"{path.name}: expected exactly one JSON member")
            with z.open(files[0]) as f: return json.load(f)
    with path.open(encoding="utf-8-sig") as f: return json.load(f)

def transform(row, filename):
    category=clean(row.get("事故類別名稱"))
    if category not in ("A1","A2"): raise ValueError("未知事故類別")
    d=date_value(row["發生日期"]); t=time_value(row["發生時間"])
    city,district=identify(row)
    location=norm(row.get("發生地點"))
    lon=numeric(row.get("經度"));lat=numeric(row.get("緯度"))
    if not (lon is not None and lat is not None and 117<=lon<=123 and 20<=lat<=27):
        lon=lat=None
    death,inj=injury(row.get("死亡受傷人數"))
    speed=numeric(row.get("速限-第1當事者"))
    speed=int(speed) if speed is not None and 0<=speed<=200 and speed.is_integer() else None
    # No unique official accident ID in this dataset. Rank 1 exact-row fingerprint
    # excludes the source filename to avoid duplicating an identical record on reimport.
    canonical=json.dumps({k:clean(v) for k,v in row.items()},sort_keys=True,ensure_ascii=False,separators=(",",":"))
    key=hashlib.sha256(canonical.encode()).hexdigest()
    return (key,category,d,t,city,district,location,lon,lat,death,inj,
            clean(row.get("天候名稱")),clean(row.get("光線名稱")),clean(row.get("道路類別-第1當事者-名稱")),
            clean(row.get("道路型態大類別名稱")),speed,clean(row.get("事故類型及型態大類別名稱")),
            clean(row.get("事故類型及型態子類別名稱")),clean(row.get("肇因研判子類別名稱-主要")),
            clean(row.get("肇因研判大類別名稱-主要")),clean(row.get("處理單位名稱警局層")),filename,
            *(clean(row.get(field)) for field in DETAIL_FIELDS.values()))

def build(source,output,replace=False):
    source=Path(source); output=Path(output)
    if not source.is_dir():raise FileNotFoundError(f"找不到來源資料夾：{source}")
    paths=sorted(p for p in source.iterdir() if p.is_file() and p.suffix.lower() in (".zip",".json") and "TMA" in p.name.upper())
    if not paths:raise ValueError("找不到 TMA 事故 JSON 或 ZIP 檔案。")
    if output.exists() and not replace:raise FileExistsError(f"{output} 已存在；如要重建請使用 --replace。")
    output.parent.mkdir(parents=True,exist_ok=True)
    tmp=output.with_suffix(".building.db")
    if tmp.exists():raise FileExistsError(f"暫存檔 {tmp} 已存在，請確認後移除再重試。")
    reports=[]; conn=sqlite3.connect(tmp)
    try:
        conn.execute(CREATE)
        conn.execute("CREATE TABLE imports (filename TEXT PRIMARY KEY, category TEXT, provided_date TEXT, declared_rows INTEGER, raw_rows INTEGER, first_party_rows INTEGER, inserted INTEGER, duplicates INTEGER, rejected INTEGER, min_date TEXT, max_date TEXT)")
        sql="INSERT OR IGNORE INTO accidents ("+",".join(FIELDS)+") VALUES ("+",".join("?" for _ in FIELDS)+")"
        for path in paths:
            payload=read_source(path)
            res=payload.get("result",{})
            rows=res.get("records")
            if payload.get("success") is not True or not isinstance(rows,list) or not rows:raise ValueError(f"{path.name}: result.records 無效或為空")
            declared=res.get("total"); category=clean(res.get("事故類別"))
            if declared is not None and int(declared)!=len(rows):raise ValueError(f"{path.name}: total 與實際筆數不同")
            if not REQUIRED.issubset(rows[0]):raise ValueError(f"{path.name}: 缺必要欄位 {REQUIRED-set(rows[0])}")
            dates=[]; batch=[]; first=rejected=dupes=inserted=0
            for row in rows:
                if clean(row.get("當事者順位"))!="1":continue
                first+=1
                try:
                    if clean(row.get("事故類別名稱"))!=category:raise ValueError("事故類別不一致")
                    v=transform(row,path.name)
                    dates.append(v[2]);batch.append(v)
                except (ValueError,KeyError,TypeError):
                    rejected+=1
            before=conn.total_changes
            conn.executemany(sql,batch)
            inserted=conn.total_changes-before
            dupes=len(batch)-inserted
            rec={"filename":path.name,"category":category,"provided_date":res.get("資料提供日期"),
                 "declared_rows":declared,"raw_rows":len(rows),"first_party_rows":first,"inserted":inserted,
                 "duplicates":dupes,"rejected":rejected,"min_date":min(dates) if dates else None,"max_date":max(dates) if dates else None}
            reports.append(rec)
            conn.execute("INSERT INTO imports VALUES (?,?,?,?,?,?,?,?,?,?,?)",tuple(rec.values()))
            conn.commit()
            print(path.name, "raw",len(rows),"rank1",first,"inserted",inserted,"duplicate",dupes,"rejected",rejected,rec["min_date"],rec["max_date"],flush=True)
            del payload,res,rows,batch,dates
        conn.executescript("""CREATE INDEX idx_acc_date ON accidents(date); CREATE INDEX idx_acc_city_date ON accidents(city,date); CREATE INDEX idx_acc_category_date ON accidents(category,date); CREATE INDEX idx_acc_coords ON accidents(latitude,longitude);""")
        from optimize_database import optimize
        optimize(conn)
        from roadinsight.geography import audit_locations
        location_audit = audit_locations(conn)
        from roadinsight.address_lookup import build_street_index
        build_street_index(conn)
        conn.commit()
        counts=[dict(zip(["category","accidents","deaths","injured","unknown_city","unknown_district","missing_coords","unparsed_casualty","min_date","max_date"],r)) for r in conn.execute("""SELECT category,COUNT(*),SUM(deaths),SUM(injured),SUM(city IS NULL),SUM(district IS NULL),SUM(latitude IS NULL OR longitude IS NULL),SUM(deaths IS NULL OR injured IS NULL),MIN(date),MAX(date) FROM accidents GROUP BY category""")]
        overlap=conn.execute("""SELECT COUNT(*) FROM (SELECT date,time,location,longitude,latitude FROM accidents WHERE time IS NOT NULL AND longitude IS NOT NULL AND latitude IS NOT NULL GROUP BY date,time,location,longitude,latitude HAVING COUNT(DISTINCT category)>1)""").fetchone()[0]
        monthly=[dict(zip(("category","month","count","days","first_date","last_date"),r)) for r in conn.execute("SELECT category,substr(date,1,7),COUNT(*),COUNT(DISTINCT date),MIN(date),MAX(date) FROM accidents GROUP BY category,substr(date,1,7) ORDER BY category,substr(date,1,7)")]
        audit={"imports":reports,"summary":counts,"monthly":monthly,"cross_category_location_time_matches":overlap,"method":"Rank 1 + exact-row fingerprint; no official accident ID, counts are provisional. A1 and A2 same-time/location matches are retained for review."}
        audit["location_flags"] = location_audit
        assert conn.execute("PRAGMA integrity_check").fetchone()[0]=="ok"
        conn.close(); tmp.replace(output)
        output.with_suffix(".audit.json").write_text(json.dumps(audit,ensure_ascii=False,indent=2),encoding="utf-8")
        print(json.dumps(counts,ensure_ascii=False,indent=2),flush=True)
        return audit
    except Exception:
        conn.close()
        if tmp.exists():tmp.unlink()
        raise

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--source",type=Path,default=DATA / "raw")
    parser.add_argument("--output",type=Path,default=DATA / "roadinsight.db")
    parser.add_argument("--replace",action="store_true")
    args=parser.parse_args()
    build(args.source,args.output,args.replace)
