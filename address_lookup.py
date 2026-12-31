"""Parse public road locations and keep local estimates separate from PBS GPS."""
import math
import re
import sqlite3
import statistics
import unicodedata
from collections import defaultdict
from contextlib import ExitStack, closing
from pathlib import Path

from geography import CITY_NAMES, DISTRICT_NAMES, district_at

DATA = Path(__file__).resolve().parent / "data"
DOORS = DATA / "doorplates.db"
SECTION = re.compile(r"([一二三四五六七八九十])段")
HOUSE = re.compile(r"(\d{1,7})(?:[-之](\d{1,5}))?號(?:之(\d{1,5}))?")
STREET = re.compile(r"[\u3400-\u9fff0-9]{1,10}?(?:大道|路|街)(?:\d+段)?(?:\d+巷)?(?:\d+弄)?")
VILLAGE = re.compile(r"^[\u3400-\u9fff]{1,3}里(?:\d+鄰)?(?=[\u3400-\u9fff0-9]{2,}(?:路|街|大道))")
# In "文心路 往台灣大道 過甘肅路", the destination gives direction only.
# Require a second location cue before accepting a cross street.
AFTER_DIRECTION = re.compile(
    r"^往[\u3400-\u9fff0-9]{1,12}?(?:方向|(?:大道|路|街)(?:\d+段)?(?:方向)?)[.,。]?"
    r"(?:剛過|經過|過|接近|近|未到|(?=[\u3400-\u9fff0-9]{1,10}?(?:大道|路|街)(?:\d+段)?[口前]))"
)


def clean(text):
    value = unicodedata.normalize("NFKC", text or "").replace("台","臺")
    value = re.sub(r"\s+", "", value)
    return SECTION.sub(lambda m:str("〇一二三四五六七八九十".index(m[1]))+"段", value)


def house_id(match):
    suffix = match[2] or match[3]
    return match[1] + ("-"+suffix if suffix else "")


def describe_address(value, city, district):
    """Extract one house or an unordered pair of streets, including sections and lanes."""
    # Some follow-up reports put an update on a separate line, with just a closing star.
    value = re.sub(r"^\s*於\d{3,4}移至路側[^*\n]*\*\s*", "", value)
    # In "中正二路 和平一路交叉路口" the 和 is part of the second street.
    value = re.sub(r"([路街])\s+(?=和平[一二三四五六七八九十東西南北]*[路街])", r"\1×", value)
    text = clean(re.sub(r"\*\*[^*]*\*\*|\*[^*]*\*", "", value)).replace(city,"")
    text = re.sub(r"^\((?:\d{1,2}:\d{2}|(?:已)?排除[^)]*)\)", "", text)
    if district:
        text = text.replace(district,"")
    text = text.lstrip("-.、村*")
    text = VILLAGE.sub("", text)
    first = STREET.match(text)
    if not first:
        # Rural addresses may use a locality instead of a street.
        place=re.match(r"(?:[\u3400-\u9fff]{1,3}里)?([\u3400-\u9fff]{2,7})(?=\d)",text)
        if place and (number:=HOUSE.match(text[place.end():])):
            return ("door",place[1].removesuffix("里"),house_id(number))
        return None
    tail = text[first.end():]
    number = HOUSE.match(tail)
    if number:
        return ("door", first[0], house_id(number))
    if first[0].endswith("巷") and tail.startswith(("口","巷口")):
        return ("lane",first[0],"")
    join = AFTER_DIRECTION.match(tail) or re.match(
        r"^(?:口|[東西南北]|往[東西南北])?(?:[/+、,和與及&×]|交會|交接|交叉|[.。]?(?:近|過)|[.。])",tail)
    if not join:
        return None
    # Official accident addresses often repeat the neighbourhood on both sides of "/".
    tail = VILLAGE.sub("", tail[join.end():].lstrip("村"))
    second = STREET.match(tail)
    if not second or second[0].startswith(("往","近","過","前","旁","交叉","的交叉")) or second[0]==first[0]:
        return None
    return ("cross", *sorted((first[0],second[0])))


def map_address(key, description, city, district):
    """Only pass location parts to the map. Do not use the raw incident narrative."""
    source = clean(re.sub(r"\*[^*]*\*", "", description)).removeprefix(city).lstrip("-").removeprefix(district)
    if key:
        kind, first, second = key
        if kind == "door" and source.startswith(first + "里" + second):
            first += "里"
        if kind == "door":
            label = first + second + "號"
        elif kind == "lane":
            label = first + "口"
        else:
            label = first + " × " + second
        return dict(kind=kind, street=first, other=second, label=label)
    # A bridge identifies a vicinity, never the precise end or traffic lane.
    bridge = re.match(r"([\u3400-\u9fff]{2,6}橋)(?:[東西南北]邊|[頭上旁下]|往|附近|$)", source)
    if bridge and district:
        return dict(kind="bridge", street=bridge[1], other="", label=bridge[1]+"附近")


def metres(a,b):
    return math.hypot((a[0]-b[0])*111200, (a[1]-b[1])*101800)


def consensus(points, radius=85):
    if not points:
        return None
    centre = tuple(statistics.median(values) for values in zip(*points))
    good = [p for p in points if metres(p,centre)<=radius]
    if len(good)<len(points)*.7:
        return None
    return tuple(round(statistics.median(values),6) for values in zip(*good))


def build_street_index(db):
    """Build a display-only index of matching, unflagged addresses across all counties."""
    groups = defaultdict(list)
    rows = db.execute("""SELECT a.city,a.district,a.location,a.latitude,a.longitude
        FROM accidents a LEFT JOIN location_flags f ON a.accident_id=f.accident_id
        WHERE f.accident_id IS NULL AND a.latitude IS NOT NULL AND a.longitude IS NOT NULL
        AND a.district IS NOT NULL AND COALESCE(a.road_type,'')<>'國道'""")
    for city,district,location,lat,lon in rows:
        if not city or not location:
            continue
        key = describe_address(location,city,district)
        if key:
            groups[city,*key,district].append((lat,lon))
            if key[0]=="cross":
                bare=tuple(sorted(re.sub(r"\d+段","",v) for v in key[1:]))
                if bare!=key[1:]:
                    groups[city,"unsectioned",*bare,district].append((lat,lon))
    db.execute("""CREATE TABLE IF NOT EXISTS street_points(
        city TEXT,kind TEXT,street TEXT,other TEXT,district TEXT,lat REAL,lon REAL,
        PRIMARY KEY(city,kind,street,other,district)) WITHOUT ROWID""")
    db.execute("DELETE FROM street_points")
    def agreed():
        for key,points in groups.items():
            point=consensus(points)
            if point:
                # Keep an observed point inside the district even on a winding boundary.
                yield (*key,*min(points,key=lambda p:metres(p,point)))
    db.executemany("INSERT INTO street_points VALUES(?,?,?,?,?,?,?)",agreed())
    return db.execute("SELECT COUNT(*) FROM street_points").fetchone()[0]


def accident_address(location, city, district):
    # A house or an intersection can be the start of a measured offset.
    if not city or not district or not location:
        return None
    if "公尺" in location and re.search(r"[1-9]\d*(?:\.\d+)?公尺",location):
        return None
    return describe_address(location, city, district)


def match_accident_locations(db, door_db=DOORS):
    """Derive display points separately from the police data and hotspot inputs."""
    from road_positions import route_position
    db.execute("""CREATE TABLE IF NOT EXISTS location_matches(
        accident_id TEXT PRIMARY KEY, method TEXT NOT NULL, latitude REAL, longitude REAL,
        reference_area TEXT NOT NULL) WITHOUT ROWID""")
    db.execute("DELETE FROM location_matches")
    matches = []
    wanted = defaultdict(list)
    rows = db.execute("""SELECT f.accident_id,f.city,f.district,a.location,a.road_type
        FROM location_flags f JOIN accidents a USING(accident_id)""")
    for uid, city, district, location, road in rows:
        if not location or not district or not city:
            continue
        if road == "國道":
            hit = route_position(location)
            if hit:
                lat, lon = hit["lat"], hit["lon"]
                area = district_at(lon, lat)
                # A plausible-looking shared pin must not override a contrary milepost.
                if area == (city, district):
                    matches.append((uid, "milepost", lat, lon, city+district))
                else:
                    matches.append((uid, "conflict", None, None, "".join(area or ())))
            elif "公里" in location:
                # For instance an elevated road without its own milepost series.
                matches.append((uid, "unmapped", None, None, ""))
            continue
        key = accident_address(location, city, district)
        if key and key[0] in ("door","cross"):
            wanted[city,district,key].append(uid)

    # Never feed estimates back into the evidence. Require two distinct original
    # coordinates clustered at the same full address or the same two streets.
    evidence = defaultdict(set)
    if wanted:
        rows = db.execute("""SELECT a.city,a.district,a.location,a.latitude,a.longitude
            FROM accidents a LEFT JOIN location_flags f USING(accident_id)
            WHERE f.accident_id IS NULL AND a.road_type<>'國道' AND a.district IS NOT NULL""")
        for city, district, location, lat, lon in rows:
            if city and location:
                key = (city, district, accident_address(location, city, district))
                if key in wanted:
                    evidence[key].add((lat,lon))
    with ExitStack() as stack:
        doors = None
        if door_db and door_db.is_file():
            try:
                candidate = stack.enter_context(closing(sqlite3.connect(door_db.resolve().as_uri()+"?mode=ro",uri=True)))
                candidate.execute("SELECT city,street,district,number,lat,lon FROM doors LIMIT 0")
                doors = candidate
            except sqlite3.Error:
                pass  # Optional municipal data must not block the A1/A2 import.
        for key, uids in wanted.items():
            city, district, (kind, first, second) = key
            point = None
            if doors and kind=="door":
                point = doors.execute("""SELECT lat,lon FROM doors
                    WHERE city=? AND street=? AND district=? AND number=?""",
                    (city,first,district,second)).fetchone()
            method = "door"
            if not point:
                points = sorted(evidence[key])
                if len(points)<2:
                    continue
                centre = consensus(points, 35)
                if not centre or any(metres(p,centre)>35 for p in points):
                    continue
                point = min(points,key=lambda p:metres(p,centre))
                method = "intersection" if kind=="cross" else "address"
            lat,lon = point
            if district_at(lon,lat)==(city,district):
                matches.extend((uid,method,lat,lon,city+district) for uid in uids)
    db.executemany("INSERT INTO location_matches VALUES(?,?,?,?,?)", matches)
    return dict(db.execute("SELECT method,COUNT(*) FROM location_matches GROUP BY method"))


def nearby_crossing(db, city, district, first, second):
    """When no recorded junction matches, require a single close street meeting."""
    def points(street):
        return db.execute("SELECT lat,lon FROM doors WHERE city=? AND street=? AND district=?",
                          (city,street,district))
    bins = defaultdict(list)
    def cell(lat,lon):
        return int(lat*1400),int(lon*1400)
    for p in points(first):
        bins[cell(*p)].append(p)
    if not bins:
        return None
    midpoints=[]
    for q in points(second):
        x,y=cell(*q)
        close=[p for i in range(x-1,x+2) for j in range(y-1,y+2)
               for p in bins.get((i,j),()) if metres(p,q)<65]
        if close:
            p=min(close,key=lambda p:metres(p,q))
            midpoints.append(((p[0]+q[0])/2,(p[1]+q[1])/2))
    if len(midpoints)<2:
        return None
    return consensus(midpoints,65)


def near_door(db,city,district,street,number):
    """Use close neighbours only when their positions agree on the same street."""
    target=int(number.split("-")[0]) if number else 0
    rows=db.execute("""SELECT number,lat,lon FROM doors WHERE city=? AND street=? AND district=?
        AND CAST(number AS INT) BETWEEN ? AND ?""",(city,street,district,target-6,target+6))
    points=sorted((int(n.split("-")[0]),(lat,lon)) for n,lat,lon in rows if n.isascii() and "-" not in n)
    if not number:
        return consensus([p for n,p in points if n<=4],40)
    for n,point in points:
        if target==n:
            return point
    for parity in (target%2,1-target%2):
        left=[(n,p) for n,p in points if n%2==parity and n<target]
        right=[(n,p) for n,p in points if n%2==parity and n>target]
        if left and right:
            n,a=left[-1]
            m,b=right[0]
            if metres(a,b)<=90:
                return tuple(round(x+(y-x)*(target-n)/(m-n),6) for x,y in zip(a,b))
    return None


def lookup(city, district, key, doors, streets):
    kind,first,second = key
    def verify(rows,level):
        candidates=[(d,lat,lon) for d,lat,lon in rows if not district or d==district]
        if len(candidates)!=1:
            return None
        d,lat,lon=candidates[0]
        if district_at(lon,lat)==(city,d):
            return dict(lat=lat,lon=lon,level=level,district=d)
    if doors and kind=="door":
        hit=verify(doors.execute("SELECT district,lat,lon FROM doors WHERE city=? AND street=? AND number=?",
                                 (city,first,second)), "door")
        if hit:
            return hit
    if streets:
        level={"door":"address","lane":"lane","cross":"intersection"}[kind]
        for variant in (kind,"unsectioned") if kind=="cross" else (kind,):
            hit=verify(streets.execute("""SELECT district,lat,lon FROM street_points
                WHERE city=? AND kind=? AND street=? AND other=?""",(city,variant,first,second)),level)
            if hit:
                return hit
    if doors and district and kind in ("door","lane"):
        point=near_door(doors,city,district,first,second)
        if point:
            return verify([(district,*point)],"lane" if kind=="lane" else "near_door")
    if doors and district and kind=="cross":
        point=nearby_crossing(doors,city,district,first,second)
        if point:
            return verify([(district,*point)],"near_intersection")
    return None


def resolve_reports(rows, accident_db=None, door_db=None):
    """Enrich in memory only. Missing indexes and unclear matches fall back to area labels."""
    with ExitStack() as stack:
        def connect(path,table):
            if not path.is_file():
                return None
            try:
                db=stack.enter_context(closing(sqlite3.connect(path.resolve().as_uri()+"?mode=ro",uri=True)))
                if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",(table,)).fetchone():
                    return db
            except sqlite3.Error:
                return None
        doors=connect(door_db or DOORS,"doors")
        streets=connect(accident_db or DATA/"roadinsight.db","street_points")
        cache={}
        for row in rows:
            if row["kind"]!="local" or row["city"] not in CITY_NAMES:
                continue
            city,district=row["city"],row["district"] or ""
            description=row["description"]
            explicit=clean(description).removeprefix(city).lstrip("-")
            named=next((d for d in DISTRICT_NAMES[city] if explicit.startswith(d)),"")
            if named and named!=district:
                row["district"]=district=named
                row["approx"]=True
            if not row["approx"]:
                continue
            road=clean(row["road"]).removeprefix(city).lstrip("-").removeprefix(district)
            key=describe_address(road+description,city,district) or describe_address(description,city,district)
            if address:=map_address(key,description,city,district):
                row["mapAddress"]=address
            if not key:
                continue
            cache_key=(city,district,key)
            if cache_key not in cache:
                try:
                    cache[cache_key]=lookup(city,district,key,doors,streets)
                except sqlite3.Error:
                    cache[cache_key]=None
            if hit:=cache[cache_key]:
                row["district"]=hit["district"]
                kind,first,second=key
                label=first+{"door":second+"號","lane":"口","cross":" × "+second}[kind]
                if hit["level"].startswith("near_"):
                    label+="附近"
                row["anchor"]=dict(hit,label=label)


if __name__=="__main__":
    path = DATA / "roadinsight.db"
    with closing(sqlite3.connect(path.as_uri()+"?mode=rw",uri=True,timeout=30)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        print("Street and intersection references",build_street_index(db))
