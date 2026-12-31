"""Crash density and distinct neighbourhoods within a selected area."""
from collections import Counter, defaultdict
from datetime import date, timedelta
from math import ceil, cos, radians
import re
from statistics import mean, pstdev

from roadinsight.geography import CITY_NAMES, DISTRICT_NAMES

try:
    import numpy as np
except ImportError:  # The Flask-only installation uses the scalar path.
    np = None

RADIUS = 100
RADIUS_RANGE = (25, 500)
MINIMUM_RANGE = (2, 9999)
PERIODS = ("30", "90", "year")
NORTH = 110775
# Each grid cell spans at least the search radius across Taiwan. The grid
# only finds candidates. Test each pair in metres at its local latitude.
EAST = 111320


def distance2(a, b):
    east = EAST * cos(radians(a[1]))
    return ((a[0] - b[0]) * east) ** 2 + ((a[1] - b[1]) * NORTH) ** 2


class Neighbourhoods:
    def __init__(self, radius=RADIUS):
        self.radius2 = radius * radius
        self.xscale = 98000 / radius
        self.yscale = 110000 / radius
        self.locations = defaultdict(list)
        self.cells = defaultdict(list)

    def cell(self, point):
        return int(point[0] * self.xscale), int(point[1] * self.yscale)

    def add(self, point, rowid):
        if point not in self.locations:
            self.cells[self.cell(point)].append(point)
        self.locations[point].append(rowid)

    def nearby(self, point, cells=None):
        if cells is None:
            cells = self.cells
        x, y = self.cell(point)
        for i in range(x-1, x+2):
            for j in range(y-1, y+2):
                for other in cells.get((i, j), ()):
                    if distance2(point, other) <= self.radius2:
                        yield other

    def within(self, center):
        return [rowid for point in self.nearby(center) for rowid in self.locations[point]]

    def dense_counts(self, points, candidates):
        # Use the same local metric and duplicate weights as the scalar loop.
        # Bound temporary arrays even when a large radius covers a dense city.
        lng, lat, weights = np.asarray(candidates).T
        weights = weights.astype(np.int64)
        batch = max(1, 65536 // len(candidates))
        for start in range(0, len(points), batch):
            group = points[start:start+batch]
            x, y = np.asarray(group).T
            east = np.array([EAST * cos(radians(p[1])) for p in group])
            dx = (lng - x[:, None]) * east[:, None]
            dy = (lat - y[:, None]) * NORTH
            counts = (dx*dx + dy*dy <= self.radius2) @ weights
            yield from zip(group, counts.tolist())

    def core_counts(self, minimum):
        # Skip sparse cells before doing distance calculations on isolated rows.
        totals = {key: sum(len(self.locations[p]) for p in points)
                  for key, points in self.cells.items()}
        cores = {}
        for (x, y), points in self.cells.items():
            keys = [(i, j) for i in (x-1, x, x+1) for j in (y-1, y, y+1)]
            if sum(totals.get(key, 0) for key in keys) < minimum:
                continue
            candidates = [(p[0], p[1], len(self.locations[p])) for key in keys
                          for p in self.cells.get(key, ())]
            if np is not None and len(points) * len(candidates) >= 8192:
                cores.update((p, n) for p, n in self.dense_counts(points, candidates) if n >= minimum)
                continue
            for point in points:
                lon, lat = point
                east = EAST * cos(radians(lat))
                count = 0
                for lng, ylat, n in candidates:
                    dx, dy = (lng-lon)*east, (ylat-lat)*NORTH
                    if dx*dx+dy*dy <= self.radius2:
                        count += n
                if count >= minimum:
                    cores[point] = count
        return cores

    def peaks(self, minimum):
        # DBSCAN core components. Border points contribute to the density but
        # cannot join components. Rank a fixed-radius circle, not a long chain.
        cores = self.core_counts(minimum)
        # With larger radii, revisiting all neighbours of every core is costly.
        # Only undiscovered cores can still extend the component.
        pending = defaultdict(set)
        for point in cores:
            pending[self.cell(point)].add(point)
        peaks = []
        while cores:
            point, count = cores.popitem()
            pending[self.cell(point)].remove(point)
            stack, best = [point], (count, point)
            while stack:
                for other in list(self.nearby(stack.pop(), pending)):
                    pending[self.cell(other)].remove(other)
                    best = max(best, (cores.pop(other), other))
                    stack.append(other)
            peaks.append(best)
        chosen, occupied = [], defaultdict(list)
        for _, point in sorted(peaks, reverse=True):
            x, y = self.cell(point)
            adjacent = (p for i in range(x-2, x+3) for j in range(y-2, y+3)
                        for p in occupied.get((i, j), ()))
            if all(distance2(point, p) > 4 * self.radius2 for p in adjacent):
                chosen.append(point)
                occupied[x, y].append(point)
        return chosen


def most_common(values):
    counts = Counter(v for v in values if v)
    return min(counts, key=lambda v: (-counts[v], v), default=None)


PLACE = re.compile(r"^(" + "|".join(CITY_NAMES) + r")")
TOWNS = {city: re.compile("^(?:" + "|".join(names) + ")") for city, names in DISTRICT_NAMES.items()}
ROAD = re.compile(r"(國道\s*\d+甲?號?|(?:臺|縣|市|鄉|省道|縣道|市道|鄉道)\s*\d+[甲乙丙丁戊]?線?"
                  r"|\d+(?:縣道|市道|鄉道)|.{1,16}?(?:大道(?!路)|路|街|橋|道(?!路)))")


def street_name(location):
    roads = []
    for part in re.split(r"[/／、與&，,]", (location or "").replace("台", "臺")):
        part = part.strip()
        city = PLACE.match(part)
        if city:
            part = TOWNS[city[1]].sub("", part[city.end():].strip()).lstrip()
            part = re.sub(r"^[^\d路街道]{1,3}?[村里](?![路街道])\s*(?:\d+鄰)?", "", part)
        match = ROAD.match(part)
        if match and match[1] not in roads:
            roads.append(match[1])
    return " × ".join(sorted(roads)) or None


def nearby_name(rows):
    names = [street_name(row["location"]) for row in rows]
    # When junctions tie, prefer the pair whose approaches also occur nearby.
    counts = Counter(name for name in names if name)
    streets = Counter(road for name in names if name for road in name.split(" × "))
    candidates = [name for name in counts if " × " in name and counts[name] >= 2]
    if candidates:
        return min(candidates, key=lambda name: (
            -counts[name], -sum(streets[r] for r in name.split(" × ")), name))
    return most_common(names) or "未註明路名"


def trend(rows, end, complete):
    if not complete:
        return None
    weeks = [0] * 9
    for row in rows:
        age = (end - date.fromisoformat(row["date"])).days
        if 0 <= age < 63:
            weeks[age // 7] += 1
    baseline = mean(weeks[1:])
    return dict(recent=weeks[0], average=round(baseline, 2),
                rising=weeks[0] >= 3 and weeks[0] > baseline + 2 * pstdev(weeks[1:]))


def describe(point, rows, history, end, complete):
    center = next(r for r in rows if (r["longitude"], r["latitude"]) == point)
    a1 = sum(r["category"] == "A1" for r in rows)
    hours = [int(r["time"][:2]) // 2 * 2 for r in rows
             if r["time"] and re.match(r"^(?:[01]\d|2[0-3]):", r["time"])]
    peak = most_common(str(h).zfill(2) for h in hours)
    return dict(
        lat=point[1], lng=point[0], city=center["city"].replace("台","臺"),
        district=(center["district"] or "").replace("台","臺"),
        name=nearby_name(rows),
        count=len(rows), a1=a1, a2=len(rows)-a1,
        deaths=sum(r["deaths"] or 0 for r in rows), injured=sum(r["injured"] or 0 for r in rows),
        kind=most_common(r["accident_type"] if r["accident_subtype"] in (None, "", "其他")
                         else r["accident_subtype"] for r in rows),
        cause=most_common(r["cause"] for r in rows),
        peak=f"{peak}:00–{int(peak)+2:02}:00" if peak else None,
        trend=trend(history, end, complete),
    )


def area_hotspots(conn, period, city="", district="", cause="", category="",
                  radius=RADIUS, minimum=None, overview=False):
    # A single category uses its own national dates. Only the combined view
    # needs the intersection of the two publication windows.
    categories = (category,) if category else ("A1", "A2")
    bounds = {cat: conn.execute("""SELECT (SELECT MIN(date) FROM accidents WHERE category=?),
                                          (SELECT MAX(date) FROM accidents WHERE category=?)""",
                                (cat, cat)).fetchone() for cat in categories}
    if any(not row[0] for row in bounds.values()):
        raise ValueError("尚無足夠的 " + " 與 ".join(categories) + " 資料分析事故熱點。")
    first = date.fromisoformat(max(row[0] for row in bounds.values()))
    end = date.fromisoformat(min(row[1] for row in bounds.values()))
    start = max(first, date(end.year, 1, 1) if period == "year"
                else end - timedelta(days=int(period)-1))
    if start > end:
        raise ValueError("A1 與 A2 沒有共同的資料期間。")
    since = end - timedelta(days=62)
    # Check coverage nationally before narrowing the comparison to local events.
    # Combined results use the more frequent A2 series for the coverage check.
    complete = since >= first and conn.execute("""
        SELECT COUNT(DISTINCT date) FROM accidents
        WHERE category=? AND date BETWEEN ? AND ?
        """, (category or "A2", since.isoformat(), end.isoformat())).fetchone()[0] == 63
    start_iso = start.isoformat()
    params = [min(start, since).isoformat() if complete else start_iso, end.isoformat()]
    # The full Taiwan extent does not narrow the audited table. Unary + keeps
    # SQLite on the date/region index instead of scanning by latitude.
    where = """a.date BETWEEN ? AND ?
               AND +a.longitude BETWEEN 117 AND 123 AND +a.latitude BETWEEN 20 AND 27
               AND NOT EXISTS (SELECT 1 FROM location_flags q WHERE q.accident_id=a.accident_id)"""
    if category:
        where += " AND a.category=?"
        params.append(category)
    else:
        where += " AND a.category IN ('A1','A2')"
    if district:
        where += " AND REPLACE(TRIM(city),'台','臺')=? AND REPLACE(TRIM(district),'台','臺')=?"
        params.extend((city, district))
    elif city:
        where += " AND city IN (?,?)"
        params.extend((city, city.replace("臺", "台")))
    else:
        where += " AND city IS NOT NULL AND district IS NOT NULL"

    # Filter the source events before clustering, including the earlier weeks
    # used for the trend. Coverage and the common cutoff stay nationwide.
    if cause:
        where += " AND TRIM(a.cause)=?"
        params.append(cause)

    # Keep identifiers instead of hundreds of thousands of addresses/causes.
    # Only read detail columns for records inside a qualifying circle.
    area, earlier = Neighbourhoods(radius), Neighbourhoods(radius)
    cells = Counter()
    scale = max(2500, 250000 // radius) if city else 250
    total = 0
    for rid, lon, lat, day in conn.execute(
            "SELECT a.rowid, longitude, latitude, date FROM accidents AS a WHERE " + where, params):
        if day < start_iso:
            earlier.add((lon, lat), rid)
            continue
        area.add((lon, lat), rid)
        if minimum is None:
            cells[round(lat*scale), round(lon*scale)] += 1
        total += 1
    # Fatal crashes are sparse. In the A1-only view, two separate crashes
    # within the search radius qualify even over the full year.
    automatic = minimum is None
    if automatic:
        minimum = 2 if category == "A1" else max(4, ceil(((end - start).days + 1) / 14))
    peaks = area.peaks(minimum)
    # Sparse places may have repeat sites but no qualifying hotspots. Keep
    # these in their own result set, with the same area and radius constraints.
    centers = peaks or (area.peaks(2) if automatic and city and minimum > 2 and total >= 2 else [])
    # The map uses every qualifying circle, even when only the first ten
    # rankings need detailed street names, casualties and history.
    if not automatic:
        for center in centers:
            for lon, lat in area.nearby(center):
                cells[round(lat*scale), round(lon*scale)] += len(area.locations[lon, lat])
    spots = []
    for point in (centers[:10] if overview else centers):
        ids = area.within(point)
        if earlier.locations:
            ids.extend(earlier.within(point))
        history = []
        for offset in range(0, len(ids), 900):
            batch = ids[offset:offset+900]
            history.extend(conn.execute("""
                SELECT category, date, time, longitude, latitude, city, district, location,
                       deaths, injured, accident_type, accident_subtype, TRIM(cause) AS cause
                FROM accidents WHERE rowid IN (""" + ",".join("?" * len(batch)) + ")", batch))
        rows = [r for r in history if r["date"] >= start_iso]
        spots.append(describe(point, rows, history, end, complete))
    return dict(ok=True, city=city, district=district, cause=cause, category=category,
                start=start_iso, end=end.isoformat(), through={cat: row[1] for cat, row in bounds.items()},
                total=total, minimum=minimum, radius=radius, automatic=automatic,
                siteCount=len(centers), spots=spots if peaks else [], repeated=[] if peaks else spots,
                heat=[[y / scale, x / scale, n] for (y, x), n in cells.items()])
