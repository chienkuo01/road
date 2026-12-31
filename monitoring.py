"""Nationwide PBS accident reports and a separate historical A1/A2 comparison."""
import json
import math
import os
import re
import ssl
import statistics
import sqlite3
import subprocess
import unicodedata
from contextlib import closing
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from difflib import SequenceMatcher
from functools import lru_cache
from itertools import combinations
from pathlib import Path
from urllib.request import urlopen

from roadinsight import DATA
from roadinsight.geography import CITY_NAMES, DISTRICT_NAMES, area_anchor, district_at
from roadinsight.address_lookup import resolve_reports
from roadinsight.road_positions import ROUTE, route_position

TW = timezone(timedelta(hours=8))
FEED = "https://rtr.pbs.gov.tw/NMP103_PbsWS/resources/roadData/opendata"
WINDOWS_CURL = Path(os.environ["SystemRoot"]) / "System32" / "curl.exe" if os.name == "nt" else None
ARCHIVE = DATA / "traffic_reports.db"
UNKNOWN = "縣市待確認"
ROAD_TYPES = ("local", "freeway", "unknown")
# Shared city/route reference points observed in unrelated PBS reports.
REFERENCE = {(25.09108,121.5598), (25.12263,121.73558), (25.13978,121.71526),
             (25.045685,121.51962), (24.2,120.52)}
# Regions are only a check against gross coordinate errors, never a filter.
REGIONS = {
    "N": {"臺北市","新北市","基隆市","桃園市","新竹縣","新竹市","宜蘭縣","苗栗縣","金門縣","連江縣"},
    "M": {"新竹縣","苗栗縣","臺中市","彰化縣","南投縣","雲林縣","嘉義縣"},
    "S": {"雲林縣","嘉義縣","嘉義市","臺南市","高雄市","屏東縣","澎湖縣","臺東縣"},
    "E": {"宜蘭縣","花蓮縣","臺東縣"},
}


def normalized(value):
    return unicodedata.normalize("NFKC", str(value or "")).replace("台","臺").strip()


def place_from_text(text):
    text = normalized(text)
    city = text[:3]
    if city not in CITY_NAMES:
        return None
    rest = text[3:].lstrip(" -、")
    return city, next((d for d in DISTRICT_NAMES[city] if rest.startswith(d)), "")


def road_kind(row):
    road = normalized(row["road"])
    comment = normalized(row["description"])
    freeway = r"國道|高速公路|(?<!建)國[一二三四五六七八九十\d]+(?![路街巷])"
    surface = r"[路街橋巷弄]|大道|建高|水快|快道|[臺縣鄉省]道|臺\s*\d+|\d+(?:-\d+)?號(?!國道)"
    # The road field overrides the comment. Within a description prefer the
    # first road named, e.g. 建國一路70號前 近高速公路 is a city street.
    for field in (road, comment):
        area = place_from_text(field)
        if area:
            field = field[3:].lstrip(" -、")[len(area[1]):]
        match = re.search(f"(?P<freeway>{freeway})|(?P<local>{surface})",field)
        if match:
            return match.lastgroup
    if "高速公路局" in row["source"]:
        return "freeway"
    return "unknown"


INCIDENT_TYPES = (
    (r"追撞|追尾", "追撞"), (r"自撞", "自撞"),
    (r"擦撞|擦碰|碰擦", "擦撞"), (r"對撞|正面碰撞", "對撞"),
    (r"(?<!正面)碰撞|相撞", "碰撞"),
    (r"翻覆|翻車|側翻|仰翻", "翻覆"), (r"自摔|摔車", "摔車"),
    (r"機車倒地|機車騎士倒地", "機車倒地"),
    (r"撞(?:擊|上)?(?:內側|外側|中央)?(?:護欄|分隔島|電線?桿|島頭|路樹)", "撞固定物"),
    (r"撞(?:到|上)?行人|行人遭撞", "行人事故"),
    (r"車輛起火|火燒車|車自燃", "車輛起火"),
    (r"故障車|車輛?故障|車拋錨", "車輛故障"),
)
INCIDENT_FILTERS = tuple(name for _,name in INCIDENT_TYPES) + ("汽機車事故", "多車事故", "其他車種", "類型未載")
CAR = r"自小客車?|自小|小客車?|汽車|轎車|休旅車|計程車"
VEHICLE = rf"{CAR}|小貨車?|大貨車?|大客車?|大車|機車(?!道|便道)|聯結車|公車|客運車|砂石車|貨車|自行車"
CAUSE = (r"路面濕滑|天雨路滑|爆胎|煞車失靈|剎車失靈|未保持安全距離|未注意車前狀況|"
         r"未禮讓行人|未依規定讓車|闖紅燈|逆向行駛|疲勞駕駛|閃避動物|視線不良|車輛故障|"
         r"輪胎脫落|車速過快|變換車道不當|酒後駕車|酒駕|違規迴轉|違規左轉")
QUALIFIER = r"(?:初判)?(?:疑似|疑|可能)?(?:為|是)?"
CONSEQUENCE = r"(?:發生)?(?:交通)?(?:機車|汽車|小客車|貨車|車輛)?(?:事故|車禍|失控|自撞|自摔|追撞|翻覆|摔車|打滑|撞上|擦撞|相撞|碰撞)"
CAUSE_LINK = re.compile(rf"({QUALIFIER}因為?(?:{CAUSE}))(?=(?:而|導致|造成|引發)?{CONSEQUENCE})")
CAUSE_RESULT = re.compile(rf"({QUALIFIER}(?:{CAUSE}))(?=(?:導致|造成|引發){CONSEQUENCE})")
CAUSE_FIELD = re.compile(rf"(?:肇因|事故原因|肇事原因)[:為是]*({QUALIFIER}(?:因為?)?(?:{CAUSE}))")


@lru_cache(maxsize=4096)
def incident_summary(description):
    """Extract reported facts only. No inference of fault from a crash type."""
    text = re.sub(r"\s+", "", normalized(description))
    labels, vehicle = [], ""
    cause = ""
    for sentence in re.split(r"[,。.;、*!?()，；]",text):
        if re.search(r"非|不是|沒有|避免|防止|澄清|誤報|排除(?:了)?(?:疑似)?(?:因|" + CAUSE + ")",sentence):
            continue
        reason = CAUSE_FIELD.search(sentence) or CAUSE_LINK.search(sentence) or CAUSE_RESULT.search(sentence)
        if reason:
            cause = reason[1]
            break
    for clause in re.split(r"[,。.;:、*!?()，；]", text):
        # A speculative cause is not itself the collision type.
        if cause:
            clause = clause.replace(cause,"")
        if re.search(r"非|不是|沒有|未發生|未曾|未[追自擦碰對撞翻]|無[追自擦碰對撞翻]|避免|防止|小心|(?<!未)注意|澄清|誤報"
                     r"|疑似|疑為|疑有|疑因|可能|不確定|險些|差點",clause):
            continue
        for pattern, label in INCIDENT_TYPES:
            if re.search(pattern, clause) and label not in labels:
                labels.append(label)
        count = re.search(rf"(?<![\d+與和及])([2-9]\d?|1\d|[兩二三四五六七八九十多])(?:部|輛|臺)?(?:{VEHICLE}|車)(?:發生)?事故",clause)
        if count:
            vehicle = count[1]+"車事故"
        elif not vehicle:
            vehicles = re.findall(VEHICLE,clause)
            pair = re.search(rf"({VEHICLE})[+與和及/]\d*({VEHICLE})",clause)
            if "汽機車事故" in clause or (pair and "機車" in pair.groups() and
                    any(re.fullmatch(CAR,v) for v in pair.groups())):
                vehicle = "汽機車事故"
            elif pair:
                vehicle = "多車事故"
            elif len(vehicles)==1 and re.search(rf"(?:{VEHICLE})(?:發生)?事故",clause):
                vehicle = {"自小":"小客車","自小客":"小客車","小客":"小客車"}.get(vehicles[0],vehicles[0])+"事故"
    if "自撞" in labels and "撞固定物" in labels:
        labels.remove("撞固定物")
    return "、".join(labels) or vehicle, cause


def incident_matches(description, selected):
    if not selected:
        return True
    label, _ = incident_summary(description)
    if not label:
        return selected == "類型未載"
    if re.fullmatch(r"[\d兩二三四五六七八九十多]+車事故",label):
        return selected == "多車事故"
    types = label.split("、")
    if selected == "其他車種":
        return not any(name in INCIDENT_FILTERS for name in types)
    return selected in types


def resolve_route(item):
    """Only accept a highway estimate consistent with any known area."""
    if item["kind"] != "freeway" or not item["approx"]:
        return
    hit = route_position(item["road"],item["description"])
    if not hit:
        return
    area = district_at(hit["lon"],hit["lat"])
    if not area or area[0] not in REGIONS.get(item.get("region"),CITY_NAMES):
        return
    if item["city"] in CITY_NAMES and item["city"] != area[0]:
        return
    if item["district"] and item["district"] != area[1]:
        return
    item["city"],item["district"] = area
    item["anchor"] = hit


def locate(item, area):
    """Keep the text location when the coordinate is missing or contradictory."""
    explicit = place_from_text(item["road"]) or place_from_text(item["description"])
    source = place_from_text(item["source"])
    region = REGIONS.get(item["region"])
    conflicting = area and (
        (explicit and (explicit[0] != area[0] or explicit[1] and explicit != area))
        or (region and area[0] not in region)
        or (not explicit and source and source[0] != area[0])
    )
    item["approx"] = bool(item.get("approx") or not area or conflicting
                          or (item["lat"],item["lon"]) in REFERENCE)
    if item["approx"]:
        # A shared urban pin can still identify a county. Route origins cannot.
        fallback = (area[0], "") if area and item["kind"]=="local" and (not region or area[0] in region) else None
        # A traffic control centre may report an adjacent county's provincial road.
        if re.search(r"臺\s*\d+", normalized(item["road"])) and fallback:
            source = None
        area = explicit or source or fallback or (UNKNOWN,"")
    item["city"],item["district"] = area


def parse_feed(rows):
    if not isinstance(rows, list) or not rows:
        raise ValueError("Missing PBS reports")
    updates, reports = [], {}
    for row in rows:
        try:
            modified = datetime.fromisoformat(row["modDttm"][:19]).replace(tzinfo=TW)
            updates.append(modified)
            if "事故" not in str(row["roadtype"]):
                continue
            uid = str(row["UID"] or "").strip()
            if not uid or (uid in reports and reports[uid]["modified"] >= modified):
                continue
            stamp = datetime.fromisoformat(row["happendate"][:10]+"T"+row["happentime"][:8]).replace(tzinfo=TW)
            try:
                lon,lat = float(row.get("x1")),float(row.get("y1"))
                if not (117<=lon<=123 and 20<=lat<=27):
                    lon=lat=None
            except (ValueError,TypeError):
                lon=lat=None
            names = dict.fromkeys(str(row.get(k) or "").strip() for k in ("areaNm","road"))
            item = dict(uid=uid, modified=modified, at=stamp, lat=lat, lon=lon,
                        region=row.get("region") or "", source=row.get("srcdetail") or "",
                        direction=row.get("direction") or "", road=" ".join(n for n in names if n),
                        description=str(row.get("comment") or "")[:500])
            item["kind"] = road_kind(item)
            reports[uid] = item
        except (KeyError, TypeError, ValueError):
            continue
    if not updates:
        raise ValueError("No valid timestamps")
    # Shared reference pins occur with many different street addresses nationwide.
    descriptions = defaultdict(set)
    for r in reports.values():
        descriptions[r["lat"],r["lon"]].add(normalized(r["description"]))
    for r in reports.values():
        count = len(descriptions[r["lat"],r["lon"]])
        r["approx"] = count>=3 or (count>=2 and bool(place_from_text(r["road"])))
        locate(r,district_at(r["lon"],r["lat"]))
    return max(updates), sorted(reports.values(), key=lambda r:r["at"], reverse=True)


def read_feed():
    # Windows curl can race IPv4/IPv6 instead of waiting for the first address
    # to time out. Use only the system binary and ignore per-user curl settings.
    if WINDOWS_CURL and WINDOWS_CURL.is_file():
        try:
            result = subprocess.run(
                [str(WINDOWS_CURL), "--disable", "--fail", "--silent", "--show-error",
                 "--connect-timeout", "6", "--max-time", "24", FEED],
                capture_output=True, check=True, timeout=27, creationflags=subprocess.CREATE_NO_WINDOW)
        except subprocess.SubprocessError as exc:
            raise OSError("警廣路況下載失敗") from exc
        feed = json.loads(result.stdout)
    else:
        context = ssl.create_default_context()
        # Keep CA and hostname checks for the legacy PBS certificate chain.
        context.verify_flags &= ~ssl.VERIFY_X509_STRICT
        with urlopen(FEED, timeout=32, context=context) as response:
            feed = json.load(response)
    return parse_feed(feed.get("result") if isinstance(feed,dict) else feed)


def distance_m(a, b):
    if any(p.get("approx") or p.get("lat") is None or p.get("lon") is None for p in (a,b)):
        return math.inf
    dy = math.radians(a["lat"] - b["lat"])
    dx = math.radians(a["lon"] - b["lon"]) * math.cos(math.radians((a["lat"] + b["lat"]) / 2))
    return 6371000 * math.hypot(dx, dy)


def travel_direction(row):
    """Require a single explicit direction, never infer it from place names."""
    field = normalized(row.get("direction"))
    road = normalized(row.get("road"))
    note = re.sub(r"\*[^*]*\*", "", normalized(row.get("description")))
    if re.search(r"雙向|南北向|東西向", field + " " + road + " " + note):
        return ""
    directions = set()
    for value in (field, road, note):
        # e.g.「屏東下交流道」and「臺北下匝道」do not give the direction.
        for match in re.finditer(r"[東西南北](?:向|行)|北上|南下|(?:往|向)[東西南北](?=$|[\s.,。]|行駛)", value):
            token = match[0]
            directions.add(token[-1] if token[0] in "往向" else token[0])
    if field in ("東", "西", "南", "北"):
        directions.add(field)
    return directions.pop() if len(directions) == 1 else ""


def corridor_name(row):
    if row.get("approx") or row.get("lat") is None or row.get("lon") is None:
        return ""
    direction = travel_direction(row)
    if not direction:
        return ""
    road = normalized(row.get("road"))
    area = place_from_text(road)
    if area:
        road = road[3:].lstrip(" -、")[len(area[1]):].strip(" -、")
    # A county/district alone is not a road. Only use a leading road name
    # from the description so that an exit or diversion isn't the route.
    source = road or normalized(row.get("description"))
    highway = ROUTE.search(road) if road else ROUTE.match(source)
    provincial = re.search(r"臺\s*(\d{1,3}[甲乙丙丁]?)線", road) if road else re.match(r"臺\s*(\d{1,3}[甲乙丙丁]?)線", source)
    if highway:
        number, branch, _ = highway.groups()
        if not number.isdigit():
            number = str("〇一二三四五六七八九十".index(number))
        name = "國道" + number + branch + "號"
    elif provincial:
        name = "臺" + provincial[1] + "線"
    else:
        street = re.match(r"([\u3400-\u9fff0-9]{1,12}?(?:大道|路|街|橋)(?:[一二三四五六七八九十\d]+段)?)", source)
        if not street or row.get("city") not in CITY_NAMES:
            return ""
        name = row["city"] + street[1]
    if "高架" in source and "高架" not in name:
        name += "高架"
    return f"{name} {direction}向"


def link_corridors(rows, items, now=None):
    """Emit edges, not totals: filters and replay frames can remove endpoints."""
    groups = defaultdict(list)
    for row, item in zip(rows, items):  # newest first, already deduplicated
        if now and now-row["at"] >= timedelta(minutes=20):
            break
        name = corridor_name(row)
        if not name:
            continue
        for other, peer in reversed(groups[name]):
            if other["at"]-row["at"] >= timedelta(minutes=20):
                break
            if distance_m(row, other) <= 1000:
                for a,b in ((item,peer),(peer,item)):
                    a["corridor"] = name
                    a.setdefault("corridorPeers", []).append(b["uid"])
        groups[name].append((row,item))


def signature(row):
    comment = normalized(row["description"])
    direction = travel_direction(row)
    km = re.search(r"(\d+(?:\.\d+)?)\s*(?:公里|[kK])",comment)
    cleaned = re.sub(r"\*[^*]*\*","",comment)
    cleaned = re.sub(r"[\W_]|發生|車禍|事故|通知|排除|通報","",cleaned)
    return (normalized(row["road"]), direction,
            float(km[1]) if km else None, cleaned)


def same_event(a,b):
    # Require positive road/text evidence. Different directions or mileage win.
    if a["city"]!=b["city"] or a["kind"]!=b["kind"]:
        return False
    if a["district"] and b["district"] and a["district"]!=b["district"]:
        return False
    road,way,km,msg = a["_signature"]
    road2,way2,km2,msg2 = b["_signature"]
    if road!=road2 or (way and way2 and way!=way2) or (km is not None and km2 is not None and km!=km2):
        return False
    if not (a["approx"] or b["approx"]) and distance_m(a,b)>120:
        return False
    similarity = SequenceMatcher(None,msg,msg2).ratio()
    if road and km is not None and km==km2 and way and way==way2:
        return similarity>=.55
    if re.findall(r"\d+",msg)!=re.findall(r"\d+",msg2):
        return False
    return min(len(msg),len(msg2))>=6 and similarity>=.84


def group_events(rows):
    """Group probable updates in the requested window, keeping every original UID."""
    groups = []
    for r in sorted(rows,key=lambda r:r["at"]):
        r=dict(r, _signature=signature(r), related=[])
        match = None
        for prior in reversed(groups):
            if r["at"]-prior["at"] > timedelta(minutes=15):
                break
            if same_event(r,prior):
                match = prior
                break
        if match is None:
            groups.append(r)
        else:
            match["approx"] = match["approx"] or r["approx"]
            match["related"].append({k:r[k] for k in ("uid","at","road","description")})
    for r in groups:
        del r["_signature"]
    return groups[::-1]


def display_item(row,nearby,format_time):
    result = {k:row.get(k) for k in ("uid","city","district","kind","lat","lon","road","description")}
    if result["city"] == UNKNOWN:
        result["city"] = ""
    result["incidentType"],result["reportedCause"] = incident_summary(row.get("description"))
    result.update(at=row["at"].strftime(format_time), approx=bool(row.get("approx")),
                  nearby=row["uid"] in nearby, related=[
                      dict(r,at=r["at"].strftime(format_time)) for r in row.get("related",())])
    if result["approx"]:
        result["anchor"] = row.get("anchor") or area_anchor(result["city"], result["district"])
        if row.get("mapAddress"):
            result["mapAddress"] = row["mapAddress"]
    return result


def detect(reports, now, *, corridor=True, proximity=True, hourly=True):
    recent = sorted((r for r in reports if 0 <= (now-r["at"]).total_seconds() < 3600),
                    key=lambda r:r["at"], reverse=True)
    half_hour = [r for r in recent if proximity and (now-r["at"]).total_seconds()<1800 and not r.get("approx")]
    nearby, district_nearby = set(), set()
    for a,b in combinations(half_hour,2):
        if distance_m(a,b)<=500:
            nearby.update((a["uid"],b["uid"]))
            if a["district"] and (a["city"],a["district"]) == (b["city"],b["district"]):
                district_nearby.update((a["uid"],b["uid"]))
    items = [dict(display_item(r,nearby,"%H:%M"), districtNearby=r["uid"] in district_nearby)
             for r in recent]
    if corridor:
        link_corridors(recent, items, now)
    result = report_summary(items, Counter(r["city"] for r in recent))
    result["burst"] = hourly and result["burst"]
    return result


def report_summary(items, peaks):
    peak = max(peaks[city] for city in CITY_NAMES)
    return dict(items=items, nearby=sum(r["nearby"] for r in items),
                reports=sum(1+len(r["related"]) for r in items),
                districts=len({(r["city"],r["district"]) for r in items if r["district"]}),
                peaks={city:peaks[city] for city in CITY_NAMES}, peak=peak, burst=peak>=5)


def archive():
    db = sqlite3.connect(ARCHIVE, timeout=10)
    db.row_factory = sqlite3.Row
    db.executescript("""
        CREATE TABLE IF NOT EXISTS reports(
            uid TEXT PRIMARY KEY, modified TEXT, at TEXT, district TEXT, lat REAL, lon REAL,
            road TEXT, description TEXT);
        CREATE INDEX IF NOT EXISTS reports_time ON reports(at);
        CREATE TABLE IF NOT EXISTS polling(
            slot INTEGER PRIMARY KEY, checked TEXT, fetched TEXT, latest TEXT, error TEXT);
    """)
    # Existing rows predate national coverage. Keep them, including failed checks.
    with db:
        db.execute("BEGIN IMMEDIATE")
        columns = {r["name"] for r in db.execute("PRAGMA table_info(reports)")}
        for field,spec in (("city","TEXT NOT NULL DEFAULT '桃園市'"),("region","TEXT NOT NULL DEFAULT ''"),
                           ("source","TEXT NOT NULL DEFAULT ''"),("direction","TEXT NOT NULL DEFAULT ''"),
                           ("approx","INTEGER NOT NULL DEFAULT 0")):
            if field not in columns:
                db.execute(f"ALTER TABLE reports ADD COLUMN {field} {spec}")
        if not any(r["name"]=="nationwide" for r in db.execute("PRAGMA table_info(polling)")):
            db.execute("ALTER TABLE polling ADD COLUMN nationwide INTEGER NOT NULL DEFAULT 0")
    return db


def check_pending(row):
    return bool(row and row["checked"] and not row["error"] and
                (not row["fetched"] or row["checked"] > row["fetched"]))


def next_check(row, now):
    """Share one PBS request per minute, including the Windows scheduled task."""
    if not row or not row["nationwide"] or not row["checked"] or row["slot"]!=int(now.timestamp())//600:
        return 0
    started = datetime.fromisoformat(row["checked"])
    if check_pending(row) and 0 <= (now-started).total_seconds() < 50:
        return 3  # Another client is downloading. Recheck the local archive soon.
    if started.replace(second=0,microsecond=0) == now.replace(second=0,microsecond=0):
        return 60-now.second
    return 0


def poll():
    with closing(archive()) as db:
        # Keep the ten-minute archive keys for historical coverage. Retain the
        # last successful snapshot while a newer check in that slot is running.
        with db:
            db.execute("BEGIN IMMEDIATE")
            now = datetime.now(TW)
            check = db.execute("SELECT * FROM polling ORDER BY slot DESC LIMIT 1").fetchone()
            if next_check(check,now):
                return
            slot = int(now.timestamp()) // 600
            started = now.isoformat(timespec="microseconds")
            db.execute("""INSERT INTO polling(slot,checked,nationwide) VALUES (?,?,1)
                ON CONFLICT(slot) DO UPDATE SET checked=excluded.checked,nationwide=1,
                fetched=CASE WHEN nationwide THEN fetched END,
                latest=CASE WHEN nationwide THEN latest END,error=NULL""", (slot,started))
        try:
            latest, rows = read_feed()
            with db:
                db.execute("BEGIN IMMEDIATE")
                if not db.execute("SELECT 1 FROM polling WHERE slot=? AND checked=?", (slot,started)).fetchone():
                    return
                db.executemany("""
                    INSERT INTO reports(uid,modified,at,district,lat,lon,road,description,city,region,source,direction,approx)
                    VALUES(:uid,:modified,:at,:district,:lat,:lon,:road,:description,:city,:region,:source,:direction,:approx)
                    ON CONFLICT(uid) DO UPDATE SET modified=excluded.modified, at=excluded.at,
                    city=excluded.city, district=excluded.district, lat=excluded.lat, lon=excluded.lon,
                    road=excluded.road, description=excluded.description, region=excluded.region, source=excluded.source,
                    direction=excluded.direction, approx=excluded.approx
                    WHERE excluded.modified >= reports.modified
                """, (dict(r, modified=r["modified"].isoformat(), at=r["at"].isoformat()) for r in rows))
                db.execute("UPDATE polling SET fetched=?,latest=? WHERE slot=?",
                           (datetime.now(TW).isoformat(timespec="microseconds"),latest.isoformat(),slot))
        except Exception as exc:
            with db:
                db.execute("UPDATE polling SET error=? WHERE slot=? AND checked=?",
                           (str(exc)[:200] or type(exc).__name__,slot,started))
            raise


def reports_between(db, start, end, accident_db=None, incident=""):
    rows = db.execute("SELECT * FROM reports WHERE at>=? AND at<? ORDER BY at DESC",
                      (start.isoformat(),end.isoformat()))
    result = []
    for row in rows:
        # Filter individual reports before merging, proximity checks and playback.
        if not incident_matches(row["description"],incident):
            continue
        item = dict(row, at=datetime.fromisoformat(row["at"]), kind=road_kind(row))
        if not item["approx"]:
            area = (row["city"],row["district"]) if row["lat"] is not None and row["lon"] is not None else None
            locate(item,area)
        resolve_route(item)
        result.append(item)
    resolve_reports(result,accident_db)
    return result


def road_groups(rows, analyze):
    events = group_events(rows)
    # A county-level update can belong to a known event without naming its
    # district. Preserve county deduplication, but keep district playback
    # strictly limited to reports identified in that district.
    districts = {r["uid"]:r["district"] for r in rows}
    mixed = any(r["district"] != districts[other["uid"]] for r in events for other in r["related"])
    known = group_events([r for r in rows if r["district"]]) if mixed else None

    def summarize(kind=None):
        def select(source):
            return [r for r in source if r["kind"]==kind] if kind else source
        result = analyze(select(events))
        if known is not None:
            result["districtItems"] = analyze(select(known))["items"]
        return result

    result = summarize()
    result["byRoad"] = {kind: summarize(kind) for kind in ROAD_TYPES}
    return result


def coverage(db,start,end):
    # Each ten-minute slot needs a successful check. Old regional checks never
    # imply nationwide coverage. A feed may contain earlier events after a gap.
    first = int(start.timestamp())//600
    last = int((end-timedelta(microseconds=1)).timestamp())//600
    checks = db.execute("""SELECT slot,checked,fetched,error,nationwide FROM polling
        WHERE slot BETWEEN ? AND ? ORDER BY slot""",(first,last)).fetchall()
    # A failed refresh cannot undo a successful capture earlier in the same slot.
    good = {r["slot"] for r in checks if r["fetched"] and
            (not r["error"] or (r["checked"] and r["checked"] > r["fetched"]))}
    legacy = sum(not r["nationwide"] and r["slot"] in good for r in checks)
    missing = [slot for slot in range(first,last+1) if slot not in good]
    return dict(expected=last-first+1, successful=len(good), legacy=legacy,
                missing=len(missing), complete=not (missing or legacy),
                first_gap=datetime.fromtimestamp(missing[0]*600,TW).isoformat() if missing else None)


def query_reports(start,end,accident_db=None,incident=""):
    if not timedelta(0)<end-start<=timedelta(days=1):
        raise ValueError("請選擇 24 小時內的有效時段。")
    with closing(archive()) as db:
        rows = reports_between(db,start,end,accident_db,incident)
        first = db.execute("SELECT MIN(at) FROM reports").fetchone()[0]
        latest = db.execute("SELECT MAX(latest) FROM polling").fetchone()[0]
        stats = coverage(db,start,end)
    return dict(ok=True, first=first, latest=latest, coverage=stats, **road_groups(rows,analyze_period))


def analyze_period(rows):
    # Rows are newest first. Record when a pair first qualified, so a replay
    # can reuse the query rules without showing a later alert in an early frame.
    nearby_from, district_nearby_from, peaks, hour_counts = {}, {}, Counter(), []
    for i,a in enumerate(rows):
        count = district_count = 1
        for j in range(i+1,len(rows)):
            b = rows[j]
            seconds = (a["at"]-b["at"]).total_seconds()
            if seconds>=3600:
                break
            same_city = a["city"]==b["city"]
            same_district = same_city and a["district"] and a["district"]==b["district"]
            if same_city:
                count += 1
            if same_district:
                district_count += 1
            if seconds<1800 and distance_m(a,b)<=500:
                for uid in (a["uid"], b["uid"]):
                    nearby_from[uid] = a["at"]
                    if same_district:
                        district_nearby_from[uid] = a["at"]
        hour_counts.append((count,district_count))
        peaks[a["city"]] = max(peaks[a["city"]],count)
    items = []
    for row, (count,district_count) in zip(rows, hour_counts):
        item = display_item(row, nearby_from, "%m/%d %H:%M")
        item.update(time=row["at"].isoformat(), hourCount=count, districtHourCount=district_count)
        if row["uid"] in district_nearby_from:
            item["districtNearbyFrom"] = district_nearby_from[row["uid"]].isoformat()
        if item["nearby"]:
            item["nearbyFrom"] = nearby_from[row["uid"]].isoformat()
        for related, original in zip(item["related"], row.get("related", ())):
            related["time"] = original["at"].isoformat()
        items.append(item)
    link_corridors(rows, items)
    return report_summary(items, peaks)


class Monitor:
    def current(self,accident_db=None,incident="",cached=False):
        if not cached:
            try:
                poll()
            except (OSError,ValueError,TypeError,EOFError):
                pass
        now = datetime.now(TW)
        with closing(archive()) as db:
            db.execute("BEGIN")
            check = db.execute("SELECT * FROM polling ORDER BY slot DESC LIMIT 1").fetchone()
            delay = next_check(check,now)
            success = db.execute("SELECT * FROM polling WHERE fetched IS NOT NULL ORDER BY slot DESC LIMIT 1").fetchone()
            if not success:
                return dict(ok=False, retryAfter=delay, pending=check_pending(check),
                            error="暫時無法取得警廣通報，稍後會自動重試。")
            start = now-timedelta(hours=1)
            reports = reports_between(db,start,now+timedelta(microseconds=1),accident_db,incident)
            windows = {minutes: coverage(db,now-timedelta(minutes=minutes),now)
                       for minutes in (20,30,60)}
        # PBS's latest modification can stay unchanged during a quiet period.
        # Successful polls still cover their slots, even with no new accidents.
        failed = bool(check["error"])
        def analyze(group):
            return detect(group, now,
                          corridor=not failed and windows[20]["complete"],
                          proximity=not failed and windows[30]["complete"],
                          hourly=not failed and windows[60]["complete"])
        return dict(ok=True, fetched=success["fetched"],latest=success["latest"],
                    coverage=windows[60], windows=windows, retryAfter=delay,
                    pending=check_pending(check), stale=failed, failed=failed,
                    **road_groups([r for r in reports if r["at"]>start],analyze))


def historical_example(conn, city=""):
    """Find the latest high hour against the preceding eight matching weekdays."""
    if city and city not in CITY_NAMES:
        raise ValueError("無效縣市")
    condition = "AND city=?" if city else ""
    counts = Counter()
    dates = set()
    for day, hour, total in conn.execute(f"""
        SELECT date, substr(time,1,2), COUNT(*) FROM accidents
        WHERE category IN ('A1','A2') AND time IS NOT NULL {condition}
        GROUP BY date, substr(time,1,2) ORDER BY date DESC, 2 DESC
    """, (city,) if city else ()):
        stamp = datetime.fromisoformat(day + "T" + hour + ":00")
        dates.add(stamp.date())
        counts[stamp] = total
    last = max(dates, default=None)
    for stamp, actual in counts.items():
        if stamp.date() == last:
            continue
        prior = [stamp - timedelta(weeks=n) for n in range(8, 0, -1)]
        if any(t.date() not in dates for t in prior):
            continue
        samples = [counts[t] for t in prior]
        mean, sd = statistics.mean(samples), statistics.stdev(samples)
        if sd and (actual - mean) / sd >= 3:
            return dict(ok=True, city=city, day=stamp.strftime("%Y-%m-%d"), hour=stamp.hour,
                        mean=round(mean, 1), z=round((actual-mean)/sd, 2), actual=actual,
                        series=[dict(day=t.strftime("%m/%d"), count=counts[t]) for t in prior + [stamp]])
    return dict(ok=False, city=city, error=(city or "全台")+"沒有足夠的歷史資料或符合門檻的時段。")


def build_replay(conn, example):
    """Replay exactly the A1/A2 records counted for the chosen comparison hour."""
    city = example["city"]
    condition = "AND a.city=?" if city else ""
    params = (example["day"], f'{example["hour"]:02}') + ((city,) if city else ())
    has_flags = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='location_flags'").fetchone()
    flags = "LEFT JOIN location_flags q ON q.accident_id=a.accident_id" if has_flags else ""
    rows = conn.execute(f"""
        SELECT a.time, a.city, a.district, a.latitude, a.longitude, a.category, a.location,
               {"q.reason" if has_flags else "NULL"}
        FROM accidents a {flags}
        WHERE a.date=? AND substr(a.time,1,2)=? AND a.category IN ('A1','A2') {condition}
        ORDER BY a.time,a.rowid
    """, params)
    events, frames = [], []
    for uid,(at,county,district,lat,lon,category,location,issue) in enumerate(rows):
        stamp = datetime.fromisoformat(example["day"]+"T"+at)
        approx = bool(issue) or lat is None or lon is None
        event = dict(uid=uid, at=stamp, city=county, district=district or "", lat=lat, lon=lon,
                     approx=approx, road=category, description=location or "")
        if approx:
            event["anchor"] = area_anchor(county,district)
        events.append(event)
        result = detect(events,stamp)
        frames.append(dict(at=at, burst=result["burst"], districts=result["districts"],
                           alertCities=[c for c,n in result["peaks"].items() if n>=5],
                           nearby=[item["uid"] for item in result["items"] if item["nearby"]]))
    for event in events:
        event["at"] = event["at"].strftime("%H:%M:%S")
    return dict(day=example["day"], city=city, events=events, frames=frames)


if __name__ == "__main__":
    poll()
