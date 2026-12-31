"""County/district lookup and a derived, rebuildable location audit."""
from collections import defaultdict
from contextlib import closing
from functools import lru_cache
import json
from pathlib import Path
import sqlite3

ROOT = Path(__file__).resolve().parent
GEO = ROOT / "static" / "data"
DISTRICT_NAMES = json.loads((GEO / "district-names.json").read_text(encoding="utf-8"))
CITY_NAMES = ("臺北市","新北市","基隆市","桃園市","新竹市","新竹縣","苗栗縣","臺中市","彰化縣",
              "南投縣","雲林縣","嘉義市","嘉義縣","臺南市","高雄市","屏東縣","宜蘭縣","花蓮縣",
              "臺東縣","澎湖縣","金門縣","連江縣")


@lru_cache(maxsize=1)
def boundary_index():
    # Index candidate polygons by tile and their non-horizontal edges by latitude.
    # The even-odd rule includes interior holes without scanning every vertex.
    tiles = defaultdict(list)
    for city in CITY_NAMES:
        path = GEO / "districts-detail" / (city + ".geojson")
        for feature in json.loads(path.read_text(encoding="utf-8"))["features"]:
            geom = feature["geometry"]
            polygons = geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]
            for rings in polygons:
                xs, ys = zip(*rings[0])
                west, east, south, north = min(xs), max(xs), min(ys), max(ys)
                edges = defaultdict(list)
                for ring in rings:
                    x1, y1 = ring[-1]
                    for x2, y2 in ring:
                        if y1 != y2:
                            edge = (x1, y1, y2, (x2-x1)/(y2-y1))
                            for band in range(int(min(y1,y2)*1000), int(max(y1,y2)*1000)+1):
                                edges[band].append(edge)
                        x1, y1 = x2, y2
                shape = (west, south, east, north, edges, (city, feature["properties"]["name"]))
                for x in range(int(west*20), int(east*20)+1):
                    for y in range(int(south*20), int(north*20)+1):
                        tiles[x,y].append(shape)
    return tiles


def district_at(lon, lat):
    if lon is None or lat is None or not (117 <= lon <= 123 and 20 <= lat <= 27):
        return None
    candidates = boundary_index().get((int(lon*20), int(lat*20)), ())
    for west, south, east, north, edges, area in candidates:
        if west <= lon <= east and south <= lat <= north:
            inside = False
            for x1, y1, y2, slope in edges.get(int(lat*1000), ()):
                if (y1 > lat) != (y2 > lat) and lon < x1+(lat-y1)*slope:
                    inside = not inside
            if inside:
                return area
    return None


@lru_cache(maxsize=23)
def _map_anchors(city):
    """Interior label points for the county layer or one county's districts."""
    path = GEO / "districts" / (city + ".geojson") if city else GEO / "taiwan-counties.geojson"
    anchors = {}
    for feature in json.loads(path.read_text(encoding="utf-8"))["features"]:
        name = feature["properties"]["name"].replace("台", "臺")
        geom = feature["geometry"]
        parts = geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]
        # A bounding-box centre can be at sea or in a neighbouring district.
        # Intersect horizontal lines with all rings and use an interior span.
        spans = []
        for rings in parts:
            ys = [p[1] for p in rings[0]]
            south, north = min(ys), max(ys)
            for ratio in (.5, .35, .65):
                lat = south + (north-south)*ratio
                crossings = []
                for ring in rings:
                    for (x,y), (x2,y2) in zip(ring,ring[1:]):
                        if (y > lat) != (y2 > lat):
                            crossings.append(x+(x2-x)*(lat-y)/(y2-y))
                crossings.sort()
                for left,right in zip(crossings[::2],crossings[1::2]):
                    spans.append(((right-left)*(north-south),lat,(left+right)/2))
        for _,lat,lon in sorted(spans, reverse=True):
            area = district_at(lon,lat)
            if area and (area == (city,name) if city else area[0] == name):
                anchors[name] = (lat,lon)
                break
    return anchors


def area_anchor(city, district=""):
    """For display only. Never substitute this position in distance calculations."""
    if city not in CITY_NAMES:
        return None
    if district and district in DISTRICT_NAMES[city]:
        point = _map_anchors(city).get(district)
        if point:
            return {"lat":point[0], "lon":point[1], "level":"district"}
    point = _map_anchors("").get(city)
    if point:
        return {"lat":point[0], "lon":point[1], "level":"city"}
    return None


def audit_locations(conn):
    """Flag suspect positions without changing any original accident or count."""
    conn.execute("""CREATE TABLE IF NOT EXISTS location_flags(
        accident_id TEXT PRIMARY KEY, city TEXT, district TEXT, category TEXT,
        reason TEXT, actual_area TEXT, shared_count INTEGER) WITHOUT ROWID""")
    conn.execute("DELETE FROM location_flags")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_flags_area ON location_flags(city,district,category)")
    # Shared coordinates are checked across the entire dataset, not just a viewport.
    shared = {(x,y): n for x,y,n in conn.execute("""
        SELECT longitude, latitude, COUNT(*) FROM accidents WHERE latitude IS NOT NULL
        GROUP BY latitude, longitude HAVING COUNT(*)>=2 AND COUNT(DISTINCT location)>1
        AND (COUNT(*)>=5 OR SUM(road_type='國道')>=2)""")}
    def flagged():
        rows = conn.execute("SELECT accident_id,city,district,category,longitude,latitude FROM accidents")
        for uid,city,district,category,x,y in rows:
            area = district_at(x,y)
            n = shared.get((x,y),0)
            if x is None or y is None:
                reason = "missing"
            elif not area:
                reason = "outside"
            elif area != (city,district):
                reason = "mismatch"
            elif n:
                reason = "shared"
            else:
                continue
            yield uid,city,district,category,reason,"".join(area or ()),n
    conn.executemany("INSERT INTO location_flags VALUES(?,?,?,?,?,?,?)", flagged())
    from address_lookup import match_accident_locations
    match_accident_locations(conn)
    return dict(conn.execute("SELECT reason,COUNT(*) FROM location_flags GROUP BY reason"))


if __name__ == "__main__":
    path = ROOT / "data" / "roadinsight.db"
    with closing(sqlite3.connect(path.as_uri()+"?mode=rw", uri=True, timeout=30)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        print(audit_locations(db))
        print(dict(db.execute("SELECT method,COUNT(*) FROM location_matches GROUP BY method")))
