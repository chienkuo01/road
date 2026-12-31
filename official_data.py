"""Check official police JSON and CSV snapshots, with an independent local cache."""
import argparse
import csv
import hashlib
import io
import json
import re
import shutil
import sqlite3
import ssl
import tempfile
import time
import zipfile
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.request import Request, urlopen

from build_database import REQUIRED, build, clean, date_value, read_source

from roadinsight import DATA, ROOT

CACHE = DATA / "official"
DB = DATA / "roadinsight.db"
STATUS = DATA / "update-status.json"
MANIFEST = CACHE / "manifest.json"
TW = timezone(timedelta(hours=8))
CHECK_HOURS = tuple(json.loads((ROOT / "tools/update_schedule.json").read_text(encoding="utf-8"))["hours"])
HEADERS = {"User-Agent":"RoadInsight/1.0 (Taiwan traffic data updater)", "Accept":"*/*"}
CATALOG = "https://data.gov.tw/api/v2/rest/dataset/"
RESOURCE = re.compile(r"https://opdadm\.moi\.gov\.tw/api/v1/no-auth/resource/api/dataset/[\da-f-]{36}/resource/[\da-f-]{36}/download", re.I)


def fetch(url, limit):
    context = ssl.create_default_context()
    if url.startswith(("https://opdadm.moi.gov.tw/", "https://data.kcg.gov.tw/", "https://data.tainan.gov.tw/", "https://data.gov.tw/")):
        # This server's issuer lacks a subject key identifier. Keep CA and hostname checks.
        context.verify_flags &= ~ssl.VERIFY_X509_STRICT
    for attempt in range(3):
        try:
            with urlopen(Request(url, headers=HEADERS), timeout=60, context=context) as response:
                content = response.read(limit + 1)
                length = response.headers.get("Content-Length")
                if len(content) > limit or not content or length and int(length) != len(content):
                    raise OSError("下載長度異常")
                return content
        except OSError:
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)


def catalog(category, *, as_csv=False):
    ids = {"A1":"12818", "A2":"13139"} if as_csv else {"A1":"57023", "A2":"57024"}
    dataset = ids[category]
    payload = json.loads(fetch(CATALOG + dataset, 4*1024*1024))
    result = payload["result"]
    if not payload["success"] or str(result["datasetId"]) != dataset:
        raise ValueError(f"{category} 官方清單編號不符")
    entries = {}
    for item in result["distribution"]:
        url = item["resourceDownloadUrl"]
        if not RESOURCE.fullmatch(url):
            raise ValueError(f"{category} 官方下載網址格式已變更")
        if category == "A1":
            name = "NPA_TMA1_JSON.json"
        else:
            name = item["resourceDescription"].strip()
            stem = "_NPA_TMA2_" if as_csv else "_NPA_TMA2_JSON_"
            if not re.fullmatch(r"\d{3}"+stem+r"(0[1-9]|1[0-2])\.zip", name, re.I):
                raise ValueError(f"無法辨認 A2 月份檔名 {name!r}")
            # One logical file per month regardless of the winning format.
            name = f"{name[:3]}_NPA_TMA2_JSON_{name[-6:-4]}.zip"
        if name in entries:
            raise ValueError(f"清單有重複檔名 {name}")
        entries[name] = {"url":url, "version":result["modifiedDate"]}
    if not entries:
        raise ValueError(f"{category} 清單為空")
    return entries


def cache_path(item):
    path = (CACHE / item["file"]).resolve()
    root = CACHE.resolve()
    if path.parent not in (root, root / "A1", root / "A2"):
        raise ValueError("無效的快取路徑")
    return path


def snapshot_path(name, digest, content):
    # Keep distinct revisions so a rejected download cannot replace a good file.
    if name.endswith(".json"):
        date = latest_date(json.loads(content)["result"]["records"])
        path = CACHE / "A1" / f"A1_{date}_{digest[:12]}.json"
    else:
        year = int(name[:3]) + 1911
        path = CACHE / "A2" / f"A2_{year}-{name[-6:-4]}_{digest[:12]}.zip"
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def download(name, entry, previous, *, recheck=False):
    CACHE.mkdir(exist_ok=True, parents=True)
    cached = cache_path(previous) if previous else None
    if (not recheck and previous.get("version") == entry["version"] and entry["version"]
            and previous.get("url") == entry["url"] and cached and cached.is_file()
            and hashlib.sha256(cached.read_bytes()).hexdigest() == previous["hash"]):
        return previous
    content = fetch(entry["url"], 100*1024*1024)
    digest = hashlib.sha256(content).hexdigest()
    target = snapshot_path(name, digest, content)
    if target.is_file() and target.read_bytes() == content:
        return dict(entry, file=target.relative_to(CACHE).as_posix(), hash=digest)
    part = target.with_suffix(".part")
    part.write_bytes(content)
    if name.endswith(".json"):
        if not content.lstrip().startswith(b"{") and not content.startswith(b"\xef\xbb\xbf{"):
            raise ValueError("A1 未收到 JSON")
    else:
        with zipfile.ZipFile(part) as archive:
            files = [i for i in archive.infolist() if i.filename.lower().endswith(".json")]
            if len(files) != 1 or not 0 < files[0].file_size <= 512*1024*1024:
                raise ValueError(f"{name} ZIP 內容異常")
    part.replace(target)
    print("Downloaded", name, len(content), flush=True)
    return dict(entry, file=target.relative_to(CACHE).as_posix(), hash=digest)


def collect(previous, *, checks=None):
    manifest = previous.copy()
    for category in ("A1", "A2"):
        entries = catalog(category)
        # The annual A1 and newest monthly A2 can change at the same URL.
        newest = max(entries)
        for name, entry in sorted(entries.items()):
            manifest[name] = download(name, entry, previous.get(name, {}), recheck=name == newest)
        if checks is not None:
            checks[category] = choose_latest(manifest, category, newest)
            # Keep the live catalog timestamp even when CSV or an older cache wins.
            checks[category]["json_updated"] = entries[newest]["version"]
    return manifest


def latest_date(rows):
    return date_value(max(clean(r["發生日期"]) for r in rows if clean(r.get("當事者順位")) == "1"))


def csv_snapshot(content, category, name):
    if category == "A2":
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            # file.csv and manifest.csv are metadata, not accident records.
            files = [i for i in archive.infolist() if i.filename.upper() == f"NPA_TMA2_{name[-6:-4]}.CSV"]
            if len(files) != 1 or not 0 < files[0].file_size <= 256*1024*1024:
                raise ValueError("無法辨識 A2 事故 CSV")
            content = archive.read(files[0])
    reader = csv.DictReader(io.TextIOWrapper(io.BytesIO(content), encoding="utf-8-sig", newline=""), strict=True)
    if not REQUIRED.issubset(reader.fieldnames or []):
        raise ValueError("CSV 缺必要欄位")
    provided, rows = None, []
    for row in reader:
        note = clean(row.get("發生年度"))
        if not clean(row["發生日期"]) and note.startswith(("資料提供日期：", "事故類別：")):
            if note.startswith("資料提供日期："):
                provided = note.split("：", 1)[1].strip()
            continue
        if None in row or None in row.values() or clean(row["事故類別名稱"]) != category:
            raise ValueError("CSV 欄位或類別不符")
        rows.append(row)
    return {"success": True, "result": {"records": rows, "total": len(rows),
            "事故類別": category, "資料提供日期": provided}}


def choose_latest(current, category, name):
    """Use at most one whole snapshot. A missing secondary feed must not block JSON."""
    js = read_source(cache_path(current[name]))["result"]["records"]
    through = latest_date(js)
    fields = set(js[0])
    del js
    try:
        entries = catalog(category, as_csv=True)
        csv_name = max(entries)
        entry = entries[csv_name]
        snapshot = csv_snapshot(fetch(entry["url"], 100*1024*1024), category, csv_name)
        rows = snapshot["result"]["records"]
        offered = latest_date(rows)
        period = (str(int(csv_name[:3])+1911)+csv_name[-6:-4]) if category == "A2" else offered[:4]
        if any(not clean(row["發生日期"]).startswith(period) for row in rows):
            raise ValueError("CSV 事故期間不符")
        if offered > through:
            if not fields.issubset(rows[0]) or offered > datetime.now(TW).date().isoformat():
                raise ValueError("CSV 缺少原有欄位或事故日期在未來")
            # Normalize only the winner for the existing importer and all its checks.
            payload = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")).encode()
            if category == "A2":
                buf = io.BytesIO()
                with zipfile.ZipFile(buf, "w") as archive:
                    info = zipfile.ZipInfo(csv_name[4:-4] + ".json")
                    archive.writestr(info, payload, compress_type=zipfile.ZIP_DEFLATED)
                payload = buf.getvalue()
            digest = hashlib.sha256(payload).hexdigest()
            target = snapshot_path(csv_name, digest, payload)
            if not target.is_file() or target.read_bytes() != payload:
                part = target.with_suffix(".part")
                part.write_bytes(payload)
                part.replace(target)
            current[csv_name] = dict(entry, file=target.relative_to(CACHE).as_posix(), hash=digest, format="CSV")
        return {"json": through, "csv": offered}
    except (OSError, ValueError, KeyError, TypeError, csv.Error, zipfile.BadZipFile) as exc:
        print(category, "CSV check failed", str(exc)[:160], flush=True)
        return {"json": through, "csv_error": True}


def save(path, value):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    temp.replace(path)


def load(path):
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


def retain_newer_files(current, previous):
    """Replace regressed downloads before rebuilding so other files can advance."""
    retained = {}
    if not DB.exists():
        return retained
    with closing(sqlite3.connect(DB.as_uri()+"?mode=ro", uri=True)) as db:
        imports = db.execute("SELECT filename, category, max_date FROM imports").fetchall()
    for name, category, last in imports:
        old, new = previous.get(name), current.get(name)
        if not old or not new or old["hash"] == new["hash"]:
            continue
        rows = read_source(cache_path(new))["result"]["records"]
        offered = latest_date(rows)
        del rows
        if offered >= last:
            continue
        source = cache_path(old)
        if hashlib.sha256(source.read_bytes()).hexdigest() != old["hash"]:
            raise ValueError(f"{name} 原始快取校驗失敗，保留原資料庫")
        current[name] = old
        retained.setdefault(category, []).append({"filename": name, "offered": offered, "kept": last})
    return retained


def prepare(manifest, old, folder):
    # A1 uses a stable filename. Keep prior years when its annual file rolls over.
    name = "NPA_TMA1_JSON.json"
    def year(item):
        rows = read_source(cache_path(item))["result"]["records"]
        return int(str(rows[0]["發生日期"])[:4])
    if (name in old and manifest[name]["hash"] != old[name]["hash"]
            and cache_path(old[name]).is_file()
            and hashlib.sha256(cache_path(old[name]).read_bytes()).hexdigest() == old[name]["hash"]):
        old_year = year(old[name])
        if year(manifest[name]) > old_year:
            manifest[f"{old_year}_{name}"] = old[name]
    for filename, item in manifest.items():
        source = cache_path(item)
        if Path(filename).name != filename or hashlib.sha256(source.read_bytes()).hexdigest() != item["hash"]:
            raise ValueError(f"{filename} 快取校驗失敗")
        shutil.copyfile(source, folder / filename)
    candidate = folder / DB.name
    audit = build(folder, candidate)
    for row in audit["imports"]:
        name = row["filename"]
        if row["rejected"] or not row["inserted"]:
            raise ValueError(f"{name} 無有效資料或有無法匯入的紀錄")
        if "TMA2" in name.upper():
            month = f"{int(name[:3])+1911}-{name[-6:-4]}"
            if row["category"] != "A2" or any(not row[k].startswith(month) for k in ("min_date","max_date")):
                raise ValueError(f"{name} 類別或月份不符")
        elif row["category"] != "A1":
            raise ValueError(f"{name} 事故類別不符")
    if DB.exists():
        with closing(sqlite3.connect(DB.as_uri()+"?mode=ro", uri=True)) as current:
            for category, month, total, last in current.execute(
                "SELECT category,substr(date,1,7),COUNT(*),MAX(date) FROM accidents GROUP BY 1,2"
            ):
                group = next((g for g in audit["monthly"] if g["category"]==category and g["month"]==month), None)
                if not group or group["last_date"] < last or group["count"] < total*.9:
                    raise ValueError(f"{category} {month} 涵蓋日期倒退或資料量大幅減少，保留原資料庫")
            backup = folder / "previous.db"
            with closing(sqlite3.connect(backup)) as dest:
                current.backup(dest)
            backup.replace(DATA / "roadinsight.previous.db")
    # Readers may briefly hold the file open on Windows.
    for retry in range(31):
        try:
            candidate.replace(DB)
            break
        except PermissionError:
            if retry == 30:
                raise
            time.sleep(1)
    candidate.with_suffix(".audit.json").replace(DB.with_suffix(".audit.json"))
    return audit["summary"]


def check_due(status, now):
    """Deduplicate successful checks only within the same scheduled interval."""
    if status.get("state") not in ("updated", "unchanged"):
        return True
    try:
        checked = datetime.fromisoformat(status["checked"])
    except (KeyError, ValueError, TypeError):
        return True
    if checked.tzinfo is None:
        return True
    now = now.astimezone(TW)
    # A delayed evening task can run after midnight when the PC wakes.
    latest = max(now.replace(hour=hour, minute=0, second=0, microsecond=0)
                 - timedelta(days=int(hour > now.hour)) for hour in CHECK_HOURS)
    return not latest <= checked <= now


def update(initial=None, *, force=False):
    CACHE.mkdir(exist_ok=True, parents=True)
    status = load(STATUS)
    now = datetime.now(TW)
    if DB.is_file() and not force and not check_due(status, now):
        return
    try:
        old = load(MANIFEST)
        checks = {}
        current = initial or collect(old, checks=checks)
        retained = retain_newer_files(current, old)
        changed = not DB.exists() or any(item["hash"] != old.get(k,{}).get("hash") for k,item in current.items())
        if changed:
            with tempfile.TemporaryDirectory(dir=DATA, prefix="incoming-") as staging:
                status["summary"] = prepare(current, old, Path(staging))
            status["updated"] = datetime.now(TW).isoformat(timespec="seconds")
        save(MANIFEST, current)
        for row in status.get("summary", []):
            row.pop("retained", None)
            row.pop("sources", None)
            if row["category"] in checks:
                row["sources"] = checks[row["category"]]
            if row["category"] in retained:
                row["retained"] = retained[row["category"]]
        status.update(state="updated" if changed else "unchanged", error=None)
    except Exception as exc:
        status.update(state="error", error=str(exc)[:300])
        raise
    finally:
        status["checked"] = now.isoformat(timespec="seconds")
        save(STATUS, status)


def ensure_database():
    """Restore a fresh checkout without relying on another PC's schedule status."""
    if DB.is_file() and DB.stat().st_size:
        return
    if DB.is_file():
        DB.rename(DB.with_suffix(".empty.db"))
    CACHE.mkdir(parents=True, exist_ok=True)
    manifest = load(MANIFEST)
    if ("NPA_TMA1_JSON.json" in manifest and any("_TMA2_" in k for k in manifest)
            and all(cache_path(i).is_file() and
                    hashlib.sha256(cache_path(i).read_bytes()).hexdigest() == i["hash"]
                    for i in manifest.values())):
        print("正在從本機 A1、A2 快取建立事故資料庫，請稍候…", flush=True)
        with tempfile.TemporaryDirectory(dir=DATA, prefix="incoming-") as folder:
            prepare(manifest, manifest, Path(folder))
    else:
        print("事故快取不完整，正在向警政署下載 A1、A2…", flush=True)
        update(force=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--force", action="store_true", help="即使本時段已檢查，仍再次核對官方檔案")
    update(force=parser.parse_args().force)
